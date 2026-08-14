import { getCookie, authComplete, authError, json, SESSION_TTL_SECONDS } from './common.js';

export async function handleGoogleAuth(_request, url, env, _corsOrigin, extId) {
  if (!extId) return new Response('Missing ext_id query parameter', { status: 400 });

  const state = crypto.randomUUID();
  const redirectUri = `${url.origin}/google/callback`;
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.readonly',
    access_type: 'offline',
    prompt: 'consent',
    state,
  });

  const headers = new Headers({
    Location: `https://accounts.google.com/o/oauth2/v2/auth?${params}`,
  });
  headers.append('Set-Cookie', `google_oauth_state=${state}; HttpOnly; Secure; SameSite=Lax; Max-Age=600; Path=/`);
  headers.append('Set-Cookie', `ext_id=${extId}; HttpOnly; Secure; SameSite=Lax; Max-Age=600; Path=/`);
  return new Response(null, { status: 302, headers });
}

export async function handleGoogleCallback(request, url, env, _corsOrigin, extId) {
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');

  if (!extId) return new Response('Missing extension ID', { status: 400 });
  if (error) return authError(url, error, 'google');

  const cookieState = getCookie(request, 'google_oauth_state');
  if (!state || !cookieState || state !== cookieState) {
    return authError(url, 'State mismatch - possible CSRF', 'google');
  }
  if (!code) return authError(url, 'Missing authorization code', 'google');

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: `${url.origin}/google/callback`,
    }),
  });

  if (!tokenRes.ok) return authError(url, 'Token exchange failed', 'google');
  const tokenData = await tokenRes.json();
  if (tokenData.error) {
    return authError(url, tokenData.error_description || tokenData.error, 'google');
  }
  if (!tokenData.refresh_token) {
    return authError(url, 'No refresh token received. Please revoke app access in Google Account settings and try again.', 'google');
  }

  try {
    const sessionToken = crypto.randomUUID();
    await env.vault.put(`google:${sessionToken}`, {
      refreshToken: tokenData.refresh_token,
      createdAt: Date.now(),
    }, SESSION_TTL_SECONDS);
    return authComplete(url, { session_token: sessionToken, provider: 'google' });
  } catch (e) {
    return authError(url, 'Failed to save session. Please try again.', 'google');
  }
}

export async function handleGoogleRefresh(body, _request, _url, env) {
  const { session_token } = body;
  if (!session_token) return json({ error: 'Missing session_token' }, 400);

  const stored = await env.vault.get(`google:${session_token}`);
  if (!stored) return json({ error: 'Session not found' }, 404);

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: stored.refreshToken,
      grant_type: 'refresh_token',
    }),
  });

  // Google returns error details with a non-2xx status (e.g. 400 invalid_grant),
  // so parse the body before deciding — checking tokenRes.ok first would make
  // the invalid_grant handling unreachable.
  let tokenData = null;
  try { tokenData = await tokenRes.json(); } catch {}

  if (tokenData && tokenData.error) {
    if (tokenData.error === 'invalid_grant') {
      // Grant revoked upstream — delete the dead session and return 401 so the
      // extension clears its local session instead of retrying forever.
      await env.vault.delete(`google:${session_token}`);
      return json({ error: 'invalid_grant' }, 401);
    }
    return json({ error: tokenData.error_description || tokenData.error }, 400);
  }
  if (!tokenRes.ok || !tokenData) return json({ error: 'Token refresh failed' }, 502);

  return json({ access_token: tokenData.access_token, expires_in: tokenData.expires_in });
}
