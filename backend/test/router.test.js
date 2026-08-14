import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/router.js';
import { memoryVault } from '../src/vault.js';

const BASE = 'https://calendar-auth.cru.org';
function env(overrides = {}) {
  return {
    vault: memoryVault(),
    waitUntil: () => {},
    GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'gsec',
    GITHUB_CLIENT_ID: 'ghid', GITHUB_CLIENT_SECRET: 'ghsec',
    EXTENSION_ID: '',
    ...overrides,
  };
}

test('OPTIONS preflight: allowed for extension origin, 403 otherwise', async () => {
  const ok = await handleRequest(new Request(`${BASE}/google/refresh`, {
    method: 'OPTIONS', headers: { Origin: 'chrome-extension://abc' },
  }), env());
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), 'chrome-extension://abc');

  const no = await handleRequest(new Request(`${BASE}/google/refresh`, {
    method: 'OPTIONS', headers: { Origin: 'https://evil.example' },
  }), env());
  assert.equal(no.status, 403);
});

test('EXTENSION_ID allowlist: unlisted extension origin rejected, listed allowed', async () => {
  const e = env({ EXTENSION_ID: 'goodid1, goodid2' });
  const no = await handleRequest(new Request(`${BASE}/google/refresh`, {
    method: 'OPTIONS', headers: { Origin: 'chrome-extension://badid' },
  }), e);
  assert.equal(no.status, 403);
  const ok = await handleRequest(new Request(`${BASE}/google/refresh`, {
    method: 'OPTIONS', headers: { Origin: 'chrome-extension://goodid2' },
  }), e);
  assert.equal(ok.status, 200);
});

test('EXTENSION_ID allowlist: unknown ext_id query param rejected with 403', async () => {
  const res = await handleRequest(
    new Request(`${BASE}/google/auth?ext_id=badid`), env({ EXTENSION_ID: 'goodid' }));
  assert.equal(res.status, 403);
});

test('malformed ext_id (cookie-attribute injection attempt) is rejected as missing', async () => {
  const res = await handleRequest(
    new Request(`${BASE}/google/auth?ext_id=abc%3B%20Max-Age%3D0`), env());
  assert.equal(res.status, 400);
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  assert.ok(!cookies.some(c => c.includes('Max-Age=0')));
});

test('unknown route returns 404', async () => {
  const res = await handleRequest(new Request(`${BASE}/nope`), env());
  assert.equal(res.status, 404);
});

test('POST route rejects non-extension origin with 403', async () => {
  const res = await handleRequest(new Request(`${BASE}/google/refresh`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  }), env());
  assert.equal(res.status, 403);
});

test('POST route rejects invalid JSON with 400', async () => {
  const res = await handleRequest(new Request(`${BASE}/google/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'chrome-extension://abc' },
    body: 'not json',
  }), env());
  assert.equal(res.status, 400);
});

test('/auth/complete renders success and error pages', async () => {
  const ok = await handleRequest(new Request(`${BASE}/auth/complete?provider=github`), env());
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /Connected to GitHub/);

  const err = await handleRequest(
    new Request(`${BASE}/auth/complete?provider=google&error=denied%20%3Cb%3E`), env());
  const errText = await err.text();
  assert.match(errText, /Sign-in failed/);
  assert.match(errText, /denied &lt;b&gt;/); // HTML-escaped
});
