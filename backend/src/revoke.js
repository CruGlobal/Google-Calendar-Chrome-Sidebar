import { json } from './common.js';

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
    // GitHub App user tokens are revoked by deleting the user's app grant.
    env.waitUntil(
      fetch(`https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/grant`, {
        method: 'DELETE',
        headers: {
          Authorization: 'Basic ' + btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`),
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ access_token: stored.accessToken }),
      }).catch(() => {})
    );
  }

  await env.vault.delete(key);
  return json({ success: true });
}
