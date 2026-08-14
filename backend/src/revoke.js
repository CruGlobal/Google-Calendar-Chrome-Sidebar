import { json } from './common.js';

const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const EXPIRY_MARGIN_MS = 60 * 1000;

// Best-effort: if the stored GitHub access token is expired (or about to be),
// the grant-DELETE below would 401 silently and leave the App grant lingering.
// Try a refresh first so the DELETE has a live token; fall back to the stored
// one (still best-effort) if the refresh itself fails.
async function freshGitHubAccessToken(stored, env) {
  const isExpired = !stored.accessTokenExpiresAt || stored.accessTokenExpiresAt - Date.now() < EXPIRY_MARGIN_MS;
  if (!isExpired || !stored.refreshToken) return stored.accessToken;

  try {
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
    const tokenData = await tokenRes.json().catch(() => null);
    if (tokenRes.ok && tokenData && tokenData.access_token) {
      return tokenData.access_token;
    }
  } catch (e) {
    // fall through to best-effort stored token
  }
  return stored.accessToken;
}

export async function handleRevoke(body, _request, _url, env) {
  const { session_token, provider } = body;
  if (!session_token || !provider) {
    return json({ error: 'Missing session_token or provider' }, 400);
  }
  if (provider !== 'google' && provider !== 'github') {
    return json({ error: 'Invalid provider' }, 400);
  }

  const key = `${provider}:${session_token}`;
  const stored = await env.vault.get(key);

  // Best-effort upstream revocation, kept alive past the response via waitUntil.
  if (provider === 'google' && stored && stored.refreshToken) {
    env.waitUntil(
      fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(stored.refreshToken)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }).catch(() => {})
    );
  }
  if (provider === 'github' && stored && stored.accessToken) {
    // Refresh a stale token BEFORE the response returns (it determines which
    // token the DELETE below uses); the DELETE itself stays queued via waitUntil.
    const accessToken = await freshGitHubAccessToken(stored, env);
    // GitHub App user tokens are revoked by deleting the user's app grant.
    env.waitUntil(
      fetch(`https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/grant`, {
        method: 'DELETE',
        headers: {
          Authorization: 'Basic ' + btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`),
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ access_token: accessToken }),
      }).catch(() => {})
    );
  }

  await env.vault.delete(key);
  return json({ success: true });
}
