export const SESSION_TTL_SECONDS = 7776000; // 90 days

export function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  const match = header.split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`));
  return match ? match.split('=')[1] : null;
}

export function escapeHtml(str) {
  return str.replace(/[<>&"']/g, c => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Redirect to /auth/complete with params in the query string; the extension
// watches tab URLs for this redirect and extracts the session token from it.
export function authComplete(url, params) {
  const query = Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return new Response(null, {
    status: 302,
    headers: { Location: `${url.origin}/auth/complete?${query}` },
  });
}

export function authError(url, message, provider) {
  return authComplete(url, { error: message, provider });
}

// Handler-result shape consumed by handlePost in router.js.
export function json(obj, status = 200) {
  return {
    body: JSON.stringify(obj),
    status,
    headers: new Headers({ 'Content-Type': 'application/json' }),
  };
}
