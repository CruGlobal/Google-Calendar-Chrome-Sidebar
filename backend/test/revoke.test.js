import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/router.js';
import { memoryVault } from '../src/vault.js';

const BASE = 'https://calendar-auth.cru.org';
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function env(overrides = {}) {
  const pending = [];
  return {
    vault: memoryVault(),
    waitUntil: (p) => pending.push(p),
    pending,
    GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'gsec',
    GITHUB_CLIENT_ID: 'ghid', GITHUB_CLIENT_SECRET: 'ghsec', EXTENSION_ID: '',
    ...overrides,
  };
}
const postJson = (body) => new Request(`${BASE}/revoke`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: 'chrome-extension://abc' },
  body: JSON.stringify(body),
});

test('revoke: missing fields 400, bad provider 400', async () => {
  assert.equal((await handleRequest(postJson({ provider: 'google' }), env())).status, 400);
  assert.equal((await handleRequest(postJson({ session_token: 's', provider: 'gitlab' }), env())).status, 400);
});

test('revoke google: deletes session and queues Google revocation via waitUntil', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return new Response('ok'); };
  const e = env();
  await e.vault.put('google:s1', { refreshToken: 'rt', createdAt: 1 }, 7776000);
  const res = await handleRequest(postJson({ session_token: 's1', provider: 'google' }), e);
  assert.equal(res.status, 200);
  assert.equal(await e.vault.get('google:s1'), null);
  await Promise.all(e.pending);
  assert.equal(e.pending.length, 1);
  assert.match(calls[0].url, /oauth2\.googleapis\.com\/revoke\?token=rt/);
});

test('revoke github: deletes session and queues app-grant deletion', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return new Response(null, { status: 204 }); };
  const e = env();
  await e.vault.put('github:s1', {
    accessToken: 'at', accessTokenExpiresAt: 1, refreshToken: 'rt',
    refreshTokenExpiresAt: 1, createdAt: 1,
  }, 7776000);
  const res = await handleRequest(postJson({ session_token: 's1', provider: 'github' }), e);
  assert.equal(res.status, 200);
  assert.equal(await e.vault.get('github:s1'), null);
  await Promise.all(e.pending);
  assert.equal(calls[0].url, 'https://api.github.com/applications/ghid/grant');
  assert.equal(calls[0].init.method, 'DELETE');
  assert.equal(calls[0].init.headers.Authorization, 'Basic ' + btoa('ghid:ghsec'));
  assert.equal(JSON.parse(calls[0].init.body).access_token, 'at');
});
