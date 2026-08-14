import { getCookie, authComplete, authError, json, SESSION_TTL_SECONDS } from './common.js';

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const TOKEN_URL = 'https://github.com/login/oauth/access_token';

export async function handleGitHubAuth(_request, url, env, _corsOrigin, extId) {
  if (!extId) return new Response('Missing ext_id query parameter', { status: 400 });

  const state = crypto.randomUUID();
  // GitHub Apps define permissions on the App itself — no scope parameter.
  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: `${url.origin}/github/callback`,
    state,
  });

  const headers = new Headers({
    Location: `https://github.com/login/oauth/authorize?${params}`,
  });
  headers.append('Set-Cookie', `github_oauth_state=${state}; HttpOnly; Secure; SameSite=Lax; Max-Age=600; Path=/`);
  headers.append('Set-Cookie', `ext_id=${extId}; HttpOnly; Secure; SameSite=Lax; Max-Age=600; Path=/`);
  return new Response(null, { status: 302, headers });
}

function tokenBundle(tokenData, createdAt) {
  return {
    accessToken: tokenData.access_token,
    accessTokenExpiresAt: Date.now() + tokenData.expires_in * 1000,
    refreshToken: tokenData.refresh_token,
    refreshTokenExpiresAt: Date.now() + tokenData.refresh_token_expires_in * 1000,
    createdAt,
  };
}

export async function handleGitHubCallback(request, url, env, _corsOrigin, extId) {
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');

  if (!extId) return new Response('Missing extension ID', { status: 400 });
  if (error) return authError(url, url.searchParams.get('error_description') || error, 'github');

  const cookieState = getCookie(request, 'github_oauth_state');
  if (!state || !cookieState || state !== cookieState) {
    return authError(url, 'State mismatch - possible CSRF', 'github');
  }
  if (!code) return authError(url, 'Missing authorization code', 'github');

  const tokenRes = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
    }),
  });

  if (!tokenRes.ok) return authError(url, 'Token exchange failed', 'github');
  const tokenData = await tokenRes.json();
  if (tokenData.error) {
    return authError(url, tokenData.error_description || tokenData.error, 'github');
  }
  if (!tokenData.refresh_token) {
    return authError(url,
      'GitHub App did not return a refresh token — enable "Expire user authorization tokens" in the App settings.',
      'github');
  }

  try {
    const sessionToken = crypto.randomUUID();
    await env.vault.put(`github:${sessionToken}`, tokenBundle(tokenData, Date.now()), SESSION_TTL_SECONDS);
    return authComplete(url, { session_token: sessionToken, provider: 'github' });
  } catch (e) {
    return authError(url, 'Failed to save session. Please try again.', 'github');
  }
}

export async function handleGitHubRetrieve(body, _request, _url, env) {
  const { session_token } = body;
  if (!session_token) return json({ error: 'Missing session_token' }, 400);

  const key = `github:${session_token}`;
  const stored = await env.vault.get(key);
  if (!stored) return json({ error: 'Session not found' }, 404);

  if (stored.accessTokenExpiresAt - Date.now() > REFRESH_MARGIN_MS) {
    return json({ access_token: stored.accessToken });
  }

  const tokenRes = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: stored.refreshToken,
    }),
  });

  let tokenData = null;
  try { tokenData = await tokenRes.json(); } catch {}

  if (tokenData && tokenData.error) {
    // GitHub rotates refresh tokens on use — a concurrent request may have
    // refreshed first, invalidating ours. Serve the winner's token if so.
    const latest = await env.vault.get(key);
    if (latest && latest.refreshToken !== stored.refreshToken) {
      return json({ access_token: latest.accessToken });
    }
    await env.vault.delete(key);
    return json({ error: tokenData.error }, 401);
  }
  if (!tokenRes.ok || !tokenData || !tokenData.access_token) {
    return json({ error: 'Token refresh failed' }, 502);
  }

  const updated = tokenBundle(tokenData, stored.createdAt);
  if (!tokenData.refresh_token) {
    // Some refresh responses omit the (unrotated) refresh_token — keep the
    // previous one rather than storing undefined/NaN and bricking the session.
    updated.refreshToken = stored.refreshToken;
    updated.refreshTokenExpiresAt = stored.refreshTokenExpiresAt;
  }
  await env.vault.put(key, updated, SESSION_TTL_SECONDS);
  return json({ access_token: updated.accessToken });
}
