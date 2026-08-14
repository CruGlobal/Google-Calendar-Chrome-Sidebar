import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/router.js';
import { memoryVault } from '../src/vault.js';

const BASE = 'https://calendar-auth.cru.org';
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function env(overrides = {}) {
  return {
    vault: memoryVault(), waitUntil: () => {},
    GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'gsec',
    GITHUB_CLIENT_ID: 'ghid', GITHUB_CLIENT_SECRET: 'ghsec', EXTENSION_ID: '',
    ...overrides,
  };
}
const postJson = (path, body) => new Request(`${BASE}${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: 'chrome-extension://abc' },
  body: JSON.stringify(body),
});

test('google/auth: 302 to Google consent with offline access and state cookie', async () => {
  const res = await handleRequest(new Request(`${BASE}/google/auth?ext_id=abc`), env());
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get('Location'));
  assert.equal(loc.origin + loc.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(loc.searchParams.get('client_id'), 'gid');
  assert.equal(loc.searchParams.get('access_type'), 'offline');
  assert.equal(loc.searchParams.get('redirect_uri'), `${BASE}/google/callback`);
  const cookies = res.headers.getSetCookie();
  assert.ok(cookies.some(c => c.startsWith('google_oauth_state=')));
  assert.ok(cookies.some(c => c.startsWith('ext_id=abc')));
});

test('google/callback: state mismatch redirects to /auth/complete with error', async () => {
  const res = await handleRequest(new Request(
    `${BASE}/google/callback?state=x&code=c`,
    { headers: { Cookie: 'google_oauth_state=y; ext_id=abc' } }), env());
  assert.equal(res.status, 302);
  assert.match(res.headers.get('Location'), /error=State%20mismatch/);
});

test('google/callback: stores refresh token in vault and redirects with session token', async () => {
  globalThis.fetch = async () => Response.json(
    { access_token: 'at', refresh_token: 'rt', expires_in: 3599 });
  const e = env();
  const res = await handleRequest(new Request(
    `${BASE}/google/callback?state=s&code=c`,
    { headers: { Cookie: 'google_oauth_state=s; ext_id=abc' } }), e);
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get('Location'));
  const session = loc.searchParams.get('session_token');
  assert.ok(session);
  assert.equal(loc.searchParams.get('provider'), 'google');
  assert.equal((await e.vault.get(`google:${session}`)).refreshToken, 'rt');
});

test('google/refresh: returns a fresh access token', async () => {
  globalThis.fetch = async () => Response.json({ access_token: 'new-at', expires_in: 3599 });
  const e = env();
  await e.vault.put('google:s1', { refreshToken: 'rt', createdAt: 1 }, 7776000);
  const res = await handleRequest(postJson('/google/refresh', { session_token: 's1' }), e);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).access_token, 'new-at');
});

test('google/refresh: invalid_grant deletes the session and returns 401', async () => {
  globalThis.fetch = async () =>
    Response.json({ error: 'invalid_grant' }, { status: 400 });
  const e = env();
  await e.vault.put('google:s1', { refreshToken: 'rt', createdAt: 1 }, 7776000);
  const res = await handleRequest(postJson('/google/refresh', { session_token: 's1' }), e);
  assert.equal(res.status, 401);
  assert.equal(await e.vault.get('google:s1'), null);
});

test('google/refresh: unknown session 404; upstream outage 502', async () => {
  const e = env();
  const notFound = await handleRequest(postJson('/google/refresh', { session_token: 'nope' }), e);
  assert.equal(notFound.status, 404);

  globalThis.fetch = async () => new Response('oops', { status: 500 });
  await e.vault.put('google:s2', { refreshToken: 'rt', createdAt: 1 }, 7776000);
  const outage = await handleRequest(postJson('/google/refresh', { session_token: 's2' }), e);
  assert.equal(outage.status, 502);
});
