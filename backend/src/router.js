import { handleAuthComplete } from './html.js';
import { handleGoogleAuth, handleGoogleCallback, handleGoogleRefresh } from './google.js';
import { handleGitHubAuth, handleGitHubCallback, handleGitHubRetrieve } from './github.js';
import { handleRevoke } from './revoke.js';

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  // Only chrome-extension:// origins; EXTENSION_ID (comma-separated) narrows to
  // specific extensions. Empty = any extension (unpacked installs have
  // per-machine IDs until the Web Store publish pins one).
  const allowedExtIds = (env.EXTENSION_ID || '').split(',').map(s => s.trim()).filter(Boolean);
  const requestOrigin = request.headers.get('Origin') || '';
  const corsOrigin = requestOrigin.startsWith('chrome-extension://')
    && (allowedExtIds.length === 0
        || allowedExtIds.includes(requestOrigin.slice('chrome-extension://'.length)))
    ? requestOrigin
    : null;

  if (request.method === 'OPTIONS') {
    if (!corsOrigin) return new Response('Forbidden', { status: 403 });
    return new Response(null, {
      headers: {
        'Access-Control-Allow-Origin': corsOrigin,
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      },
    });
  }

  // GET auth routes carry the extension ID via query param / cookie;
  // POST routes derive it from the Origin header.
  let extId = url.searchParams.get('ext_id')
    || getCookieHeaderValue(request, 'ext_id')
    || (corsOrigin ? corsOrigin.replace('chrome-extension://', '') : null);

  // Reject malformed values before they get interpolated into a Set-Cookie
  // header downstream (e.g. an encoded `;` used to inject cookie attributes).
  if (extId && !/^[a-zA-Z0-9-]{1,64}$/.test(extId)) {
    extId = null;
  }

  if (allowedExtIds.length && extId && !allowedExtIds.includes(extId)) {
    return new Response('Forbidden: unknown extension ID', { status: 403 });
  }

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
    return await handler(request, url, env, corsOrigin, extId);
  } catch (e) {
    console.error('[router] Unhandled error:', e);
    return Response.json({ error: 'Internal error' }, {
      status: 500,
      headers: corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {},
    });
  }
}

function getCookieHeaderValue(request, name) {
  const header = request.headers.get('Cookie') || '';
  const match = header.split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`));
  return match ? match.split('=')[1] : null;
}

function handlePost(handler) {
  return async (request, url, env, corsOrigin) => {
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
    const result = await handler(body, request, url, env);
    return new Response(result.body, {
      status: result.status,
      headers: {
        ...Object.fromEntries(result.headers),
        'Access-Control-Allow-Origin': corsOrigin,
      },
    });
  };
}
