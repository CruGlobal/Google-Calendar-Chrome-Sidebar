import { escapeHtml } from './common.js';

// Completion page — shown briefly before the extension closes the tab.
export async function handleAuthComplete(_request, url) {
  const error = url.searchParams.get('error');
  const provider = url.searchParams.get('provider') || '';
  const label = provider === 'github' ? 'GitHub' : 'Google Calendar';

  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  };
  const style = `<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    display: flex; justify-content: center; align-items: center; min-height: 100vh;
    margin: 0; background: #f8f9fa; color: #202124; text-align: center; }
  .container { padding: 40px; }
  .error { color: #ea4335; font-size: 48px; }
  .success { color: #34a853; font-size: 48px; }
  p { color: #5f6368; font-size: 14px; }
</style>`;

  if (error) {
    return new Response(`<!DOCTYPE html>
<html lang="en"><head><title>Sign-in failed</title>${style}</head><body><div class="container">
  <div class="error">&#10007;</div>
  <h2>Sign-in failed</h2>
  <p>${escapeHtml(error)}</p>
  <p>You can close this tab and try again.</p>
</div></body></html>`, { headers });
  }

  return new Response(`<!DOCTYPE html>
<html lang="en"><head><title>Sign-in complete</title>${style}</head><body><div class="container">
  <div class="success">&#10003;</div>
  <h2>Connected to ${escapeHtml(label)}!</h2>
  <p>This tab will close automatically...</p>
</div></body></html>`, { headers });
}
