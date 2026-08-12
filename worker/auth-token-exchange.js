export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Derive CORS origin from the request — only allow chrome-extension:// origins.
    // When EXTENSION_ID is set (comma-separated IDs), only those extensions are
    // allowed; empty means any extension, since unpacked installs get a
    // per-machine ID until the extension ships with a pinned key.
    const allowedExtIds = (env.EXTENSION_ID || '').split(',').map(s => s.trim()).filter(Boolean);
    const requestOrigin = request.headers.get('Origin') || '';
    const corsOrigin = requestOrigin.startsWith('chrome-extension://')
      && (allowedExtIds.length === 0 || allowedExtIds.includes(requestOrigin.slice('chrome-extension://'.length)))
      ? requestOrigin
      : null;

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      if (!corsOrigin) {
        return new Response('Forbidden', { status: 403 });
      }
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        },
      });
    }

    // For GET routes (auth/callback), extract extension ID from query param or cookie
    // For POST routes, derive from Origin header
    const extId = url.searchParams.get('ext_id')
      || getCookie(request, 'ext_id')
      || (corsOrigin ? corsOrigin.replace('chrome-extension://', '') : null);

    if (allowedExtIds.length && extId && !allowedExtIds.includes(extId)) {
      return new Response('Forbidden: unknown extension ID', { status: 403 });
    }

    // Route table
    const routes = {
      '/google/auth': handleGoogleAuth,
      '/google/callback': handleGoogleCallback,
      '/google/refresh': handlePost(handleGoogleRefresh),
      '/github/auth': handleGitHubAuth,
      '/github/callback': handleGitHubCallback,
      '/github/retrieve': handlePost(handleGitHubRetrieve),
      '/revoke': handlePost(handleRevoke),
      '/auth/complete': handleAuthComplete,
    };

    const handler = routes[path];
    if (!handler) {
      return new Response('Not found', {
        status: 404,
        headers: corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {},
      });
    }

    try {
      return await handler(request, url, env, corsOrigin, extId, ctx);
    } catch (e) {
      return Response.json({ error: 'Internal error' }, {
        status: 500,
        headers: corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {},
      });
    }
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  const match = header.split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`));
  return match ? match.split('=')[1] : null;
}

function escapeHtml(str) {
  return str.replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * Redirect to /auth/complete with session token in query params.
 * The extension watches for this URL via chrome.tabs.onUpdated and extracts the params.
 * This avoids navigating to chrome-extension:// which Brave blocks.
 */
function authComplete(url, params) {
  const query = new URLSearchParams(params).toString();
  return new Response(null, {
    status: 302,
    headers: { Location: `${url.origin}/auth/complete?${query}` },
  });
}

function authError(url, message, provider) {
  return authComplete(url, { error: message, provider });
}

/**
 * Completion page — shown briefly before the extension closes the tab.
 * Displays success/error status to the user.
 */
async function handleAuthComplete(_request, url) {
  const error = url.searchParams.get('error');
  const provider = url.searchParams.get('provider') || '';
  const label = provider === 'github' ? 'GitHub' : 'Google Calendar';

  if (error) {
    const html = `<!DOCTYPE html>
<html lang="en"><head><title>Sign-in failed</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    display: flex; justify-content: center; align-items: center; min-height: 100vh;
    margin: 0; background: #f8f9fa; color: #202124; text-align: center; }
  .container { padding: 40px; }
  .error { color: #ea4335; font-size: 48px; }
  p { color: #5f6368; font-size: 14px; }
</style></head><body><div class="container">
  <div class="error">&#10007;</div>
  <h2>Sign-in failed</h2>
  <p>${escapeHtml(error)}</p>
  <p>You can close this tab and try again.</p>
</div></body></html>`;
    return new Response(html, { headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    } });
  }

  const html = `<!DOCTYPE html>
<html lang="en"><head><title>Sign-in complete</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    display: flex; justify-content: center; align-items: center; min-height: 100vh;
    margin: 0; background: #f8f9fa; color: #202124; text-align: center; }
  .container { padding: 40px; }
  .success { color: #34a853; font-size: 48px; }
  p { color: #5f6368; font-size: 14px; }
</style></head><body><div class="container">
  <div class="success">&#10003;</div>
  <h2>Connected to ${escapeHtml(label)}!</h2>
  <p>This tab will close automatically...</p>
</div></body></html>`;
  return new Response(html, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  } });
}

/**
 * Wraps a POST-only handler: validates method, parses JSON body, adds CORS.
 */
function handlePost(handler) {
  return async (request, url, env, corsOrigin, extId, ctx) => {
    if (request.method !== 'POST') {
      return new Response('Method not allowed', {
        status: 405,
        headers: corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {},
      });
    }

    if (!corsOrigin) {
      return Response.json({ error: 'Forbidden: invalid origin' }, { status: 403 });
    }

    let body = {};
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, {
        status: 400,
        headers: { 'Access-Control-Allow-Origin': corsOrigin },
      });
    }

    const result = await handler(body, request, url, env, ctx);
    return new Response(result.body, {
      status: result.status,
      headers: {
        ...Object.fromEntries(result.headers),
        'Access-Control-Allow-Origin': corsOrigin,
      },
    });
  };
}

// ---------------------------------------------------------------------------
// Google OAuth Routes
// ---------------------------------------------------------------------------

async function handleGoogleAuth(_request, url, env, _corsOrigin, extId) {
  if (!extId) {
    return new Response('Missing ext_id query parameter', { status: 400 });
  }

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

async function handleGoogleCallback(request, url, env, _corsOrigin, extId) {
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');

  if (!extId) {
    return new Response('Missing extension ID', { status: 400 });
  }

  if (error) {
    return authError(url, error, 'google');
  }

  const cookieState = getCookie(request, 'google_oauth_state');
  if (!state || !cookieState || state !== cookieState) {
    return authError(url, 'State mismatch - possible CSRF', 'google');
  }

  if (!code) {
    return authError(url, 'Missing authorization code', 'google');
  }

  const redirectUri = `${url.origin}/google/callback`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    }),
  });

  if (!tokenRes.ok) {
    return authError(url, 'Token exchange failed', 'google');
  }

  const tokenData = await tokenRes.json();

  if (tokenData.error) {
    return authError(url, tokenData.error_description || tokenData.error, 'google');
  }

  if (!tokenData.refresh_token) {
    return authError(url, 'No refresh token received. Please revoke app access in Google Account settings and try again.', 'google');
  }

  try {
    const sessionToken = crypto.randomUUID();
    await env.AUTH_TOKENS.put(`google:${sessionToken}`, JSON.stringify({
      refreshToken: tokenData.refresh_token,
      createdAt: Date.now(),
    }), { expirationTtl: 7776000 });

    // Redirect to /auth/complete with session token in query params.
    // Access token is NOT in the URL — extension retrieves it via /google/refresh.
    return authComplete(url, {
      session_token: sessionToken,
      provider: 'google',
    });
  } catch (e) {
    return authError(url, 'Failed to save session. Please try again.', 'google');
  }
}

async function handleGoogleRefresh(body, _request, _url, env) {
  const { session_token } = body;
  if (!session_token) {
    return Response.json({ error: 'Missing session_token' }, { status: 400, headers: new Headers() });
  }

  const stored = await env.AUTH_TOKENS.get(`google:${session_token}`);
  if (!stored) {
    return Response.json({ error: 'Session not found' }, { status: 404, headers: new Headers() });
  }

  const { refreshToken } = JSON.parse(stored);

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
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
      await env.AUTH_TOKENS.delete(`google:${session_token}`);
      return Response.json({ error: 'invalid_grant' }, { status: 401, headers: new Headers() });
    }
    return Response.json({ error: tokenData.error_description || tokenData.error }, {
      status: 400,
      headers: new Headers(),
    });
  }

  if (!tokenRes.ok || !tokenData) {
    return Response.json({ error: 'Token refresh failed' }, { status: 502, headers: new Headers() });
  }

  return Response.json({
    access_token: tokenData.access_token,
    expires_in: tokenData.expires_in,
  }, { headers: new Headers() });
}

// ---------------------------------------------------------------------------
// GitHub OAuth Routes
// ---------------------------------------------------------------------------

async function handleGitHubAuth(_request, url, env, _corsOrigin, extId) {
  if (!extId) {
    return new Response('Missing ext_id query parameter', { status: 400 });
  }

  const state = crypto.randomUUID();

  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: `${url.origin}/github/callback`,
    scope: 'repo',
    state,
  });

  const headers = new Headers({
    Location: `https://github.com/login/oauth/authorize?${params}`,
  });
  headers.append('Set-Cookie', `github_oauth_state=${state}; HttpOnly; Secure; SameSite=Lax; Max-Age=600; Path=/`);
  headers.append('Set-Cookie', `ext_id=${extId}; HttpOnly; Secure; SameSite=Lax; Max-Age=600; Path=/`);

  return new Response(null, { status: 302, headers });
}

async function handleGitHubCallback(request, url, env, _corsOrigin, extId) {
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');

  if (!extId) {
    return new Response('Missing extension ID', { status: 400 });
  }

  if (error) {
    return authError(url, url.searchParams.get('error_description') || error, 'github');
  }

  const cookieState = getCookie(request, 'github_oauth_state');
  if (!state || !cookieState || state !== cookieState) {
    return authError(url, 'State mismatch - possible CSRF', 'github');
  }

  if (!code) {
    return authError(url, 'Missing authorization code', 'github');
  }

  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
    }),
  });

  if (!tokenRes.ok) {
    return authError(url, 'Token exchange failed', 'github');
  }

  const tokenData = await tokenRes.json();

  if (tokenData.error) {
    return authError(url, tokenData.error_description || tokenData.error, 'github');
  }

  try {
    const sessionToken = crypto.randomUUID();
    await env.AUTH_TOKENS.put(`github:${sessionToken}`, JSON.stringify({
      accessToken: tokenData.access_token,
      createdAt: Date.now(),
    }), { expirationTtl: 7776000 });

    return authComplete(url, {
      session_token: sessionToken,
      provider: 'github',
    });
  } catch (e) {
    return authError(url, 'Failed to save session. Please try again.', 'github');
  }
}

async function handleGitHubRetrieve(body, _request, _url, env) {
  const { session_token } = body;
  if (!session_token) {
    return Response.json({ error: 'Missing session_token' }, { status: 400, headers: new Headers() });
  }

  const stored = await env.AUTH_TOKENS.get(`github:${session_token}`);
  if (!stored) {
    return Response.json({ error: 'Session not found' }, { status: 404, headers: new Headers() });
  }

  const { accessToken } = JSON.parse(stored);
  return Response.json({ access_token: accessToken }, { headers: new Headers() });
}

// ---------------------------------------------------------------------------
// Revoke Route
// ---------------------------------------------------------------------------

async function handleRevoke(body, _request, _url, env, ctx) {
  const { session_token, provider } = body;
  if (!session_token || !provider) {
    return Response.json({ error: 'Missing session_token or provider' }, {
      status: 400,
      headers: new Headers(),
    });
  }

  if (provider !== 'google' && provider !== 'github') {
    return Response.json({ error: 'Invalid provider' }, { status: 400, headers: new Headers() });
  }

  const kvKey = `${provider}:${session_token}`;

  if (provider === 'google') {
    const stored = await env.AUTH_TOKENS.get(kvKey);
    if (stored) {
      const { refreshToken } = JSON.parse(stored);
      if (refreshToken) {
        // waitUntil keeps the revocation alive after the response returns —
        // a bare fetch would be cancelled by the runtime.
        ctx.waitUntil(
          fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(refreshToken)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          }).catch(() => {})
        );
      }
    }
  }

  await env.AUTH_TOKENS.delete(kvKey);

  return Response.json({ success: true }, { headers: new Headers() });
}
