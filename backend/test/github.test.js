// backend/test/github.test.js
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
const FRESH = {
  accessToken: 'at-old', accessTokenExpiresAt: Date.now() + 60 * 60 * 1000,
  refreshToken: 'rt-old', refreshTokenExpiresAt: Date.now() + 90 * 24 * 3600 * 1000,
  createdAt: 1,
};
const STALE = { ...FRESH, accessTokenExpiresAt: Date.now() + 60 * 1000 };

test('github/auth: 302 to authorize URL with NO scope param', async () => {
  const res = await handleRequest(new Request(`${BASE}/github/auth?ext_id=abc`), env());
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get('Location'));
  assert.equal(loc.origin + loc.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(loc.searchParams.get('client_id'), 'ghid');
  assert.equal(loc.searchParams.has('scope'), false);
  assert.ok(res.headers.getSetCookie().some(c => c.startsWith('github_oauth_state=')));
});

test('github/callback: stores full token bundle and redirects with session token', async () => {
  globalThis.fetch = async () => Response.json({
    access_token: 'at1', expires_in: 28800,
    refresh_token: 'rt1', refresh_token_expires_in: 15897600,
  });
  const e = env();
  const res = await handleRequest(new Request(
    `${BASE}/github/callback?state=s&code=c`,
    { headers: { Cookie: 'github_oauth_state=s; ext_id=abc' } }), e);
  assert.equal(res.status, 302);
  const session = new URL(res.headers.get('Location')).searchParams.get('session_token');
  const stored = await e.vault.get(`github:${session}`);
  assert.equal(stored.accessToken, 'at1');
  assert.equal(stored.refreshToken, 'rt1');
  assert.ok(stored.accessTokenExpiresAt > Date.now());
  assert.ok(stored.refreshTokenExpiresAt > stored.accessTokenExpiresAt);
});

test('github/callback: missing refresh_token fails loudly (App misconfigured)', async () => {
  globalThis.fetch = async () => Response.json({ access_token: 'at1' });
  const res = await handleRequest(new Request(
    `${BASE}/github/callback?state=s&code=c`,
    { headers: { Cookie: 'github_oauth_state=s; ext_id=abc' } }), env());
  assert.match(new URL(res.headers.get('Location')).searchParams.get('error'),
    /Expire user authorization tokens/);
});

test('github/retrieve: fresh token served without contacting GitHub', async () => {
  globalThis.fetch = async () => { throw new Error('must not fetch'); };
  const e = env();
  await e.vault.put('github:s1', FRESH, 7776000);
  const res = await handleRequest(postJson('/github/retrieve', { session_token: 's1' }), e);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).access_token, 'at-old');
});

test('github/retrieve: near-expiry token is refreshed and rotated bundle stored', async () => {
  let sentBody = null;
  globalThis.fetch = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    return Response.json({
      access_token: 'at-new', expires_in: 28800,
      refresh_token: 'rt-new', refresh_token_expires_in: 15897600,
    });
  };
  const e = env();
  await e.vault.put('github:s1', STALE, 7776000);
  const res = await handleRequest(postJson('/github/retrieve', { session_token: 's1' }), e);
  assert.equal((await res.json()).access_token, 'at-new');
  assert.equal(sentBody.grant_type, 'refresh_token');
  assert.equal(sentBody.refresh_token, 'rt-old');
  const stored = await e.vault.get('github:s1');
  assert.equal(stored.refreshToken, 'rt-new'); // rotation persisted
});

test('github/retrieve: refresh response missing refresh_token keeps old refresh token', async () => {
  globalThis.fetch = async () => Response.json({ access_token: 'at-new', expires_in: 28800 });
  const e = env();
  await e.vault.put('github:s1', STALE, 7776000);
  const res = await handleRequest(postJson('/github/retrieve', { session_token: 's1' }), e);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).access_token, 'at-new');
  const stored = await e.vault.get('github:s1');
  assert.equal(stored.accessToken, 'at-new');
  assert.equal(stored.refreshToken, 'rt-old'); // fell back to previous refresh token
  assert.equal(stored.refreshTokenExpiresAt, STALE.refreshTokenExpiresAt);
});

test('github/retrieve: bad_refresh_token deletes session and returns 401', async () => {
  globalThis.fetch = async () => Response.json({ error: 'bad_refresh_token' });
  const e = env();
  await e.vault.put('github:s1', STALE, 7776000);
  const res = await handleRequest(postJson('/github/retrieve', { session_token: 's1' }), e);
  assert.equal(res.status, 401);
  assert.equal(await e.vault.get('github:s1'), null);
});

test('github/retrieve: lost refresh race serves the winner token instead of 401', async () => {
  const e = env();
  await e.vault.put('github:s1', STALE, 7776000);
  globalThis.fetch = async () => {
    // Simulate a concurrent request having refreshed first
    await e.vault.put('github:s1', { ...FRESH, accessToken: 'at-winner', refreshToken: 'rt-winner' }, 7776000);
    return Response.json({ error: 'bad_refresh_token' });
  };
  const res = await handleRequest(postJson('/github/retrieve', { session_token: 's1' }), e);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).access_token, 'at-winner');
});

test('github/retrieve: unknown session 404; upstream outage 502', async () => {
  const e = env();
  const notFound = await handleRequest(postJson('/github/retrieve', { session_token: 'x' }), e);
  assert.equal(notFound.status, 404);

  globalThis.fetch = async () => new Response('oops', { status: 500 });
  await e.vault.put('github:s2', STALE, 7776000);
  const outage = await handleRequest(postJson('/github/retrieve', { session_token: 's2' }), e);
  assert.equal(outage.status, 502);
});
