# Cru AWS + GitHub App Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the auth backend off Daniel's personal Cloudflare account onto Cru AWS (Lambda + DynamoDB + Secrets Manager), replace the personal GitHub OAuth app with a CruGlobal-owned GitHub App (user-to-server, fine-grained), and repoint the extension — per Cru IT's mandate.

**Architecture:** The existing Cloudflare Worker (`worker/auth-token-exchange.js`) is ported into a runtime-agnostic `backend/src/` core (web-standard `Request`/`Response`, storage behind a small vault interface) with a thin Lambda adapter. The GitHub flow changes from OAuth-app `repo` scope to GitHub App user-to-server tokens: short-lived access tokens (~8 h) + rotating refresh tokens (~6 months) stored server-side. Route paths and the extension-facing API contract are preserved, so extension changes are limited to the backend URL. The old worker keeps running unchanged until cutover.

**Tech Stack:** Node.js ≥ 20 (ESM, global `fetch`/`Request`/`Response`/`crypto`), `node:test` (built-in) for tests, AWS SDK v3 (`@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb` — bundled in the Lambda Node runtime, injected so tests need no dependencies). Zero npm runtime dependencies, matching the project's no-dependency ethos.

## Global Constraints

- Node.js ≥ 20; ESM (`"type": "module"`); plain JavaScript, no TypeScript, no bundler.
- Zero npm runtime dependencies. AWS SDK modules are imported only in `backend/lambda.js` (provided by the Lambda runtime) and injected elsewhere.
- All backend route paths are IDENTICAL to the worker's: `/google/auth`, `/google/callback`, `/google/refresh`, `/github/auth`, `/github/callback`, `/github/retrieve`, `/revoke`, `/auth/complete`.
- Session TTL: `7776000` seconds (90 days) for both providers (unchanged).
- Error contract the extension depends on (do not change): `401`/`404` from `/google/refresh` or `/github/retrieve` means "session dead, clear local state"; other non-2xx are transient.
- CORS: only `chrome-extension://` origins; when `EXTENSION_ID` env var is set (comma-separated IDs), only those; empty = any extension origin.
- `worker/` directory is frozen — do not modify it. It is deleted in Task 9 (cutover).
- The plan uses `https://calendar-auth.cru.org` as the backend base URL. **Placeholder** — confirm the real DNS name with Cru infra and substitute consistently.
- Backend tests run with: `cd backend && node --test`

---

## Phase 0 — Prerequisites (Cru-side humans, no code)

These block **deployment** (Task 7 onward), not code tasks 1–6.

- [ ] **Register the GitHub App** under the CruGlobal org (org page → Settings → Developer settings → GitHub Apps → New GitHub App):
  - Name: `Cru Calendar Side Panel` (display name shown on the authorize screen)
  - Homepage URL: `https://github.com/CruGlobal/Google-Calendar-Chrome-Sidebar`
  - Callback URL: `https://calendar-auth.cru.org/github/callback`
  - ✅ **"Expire user authorization tokens" MUST be enabled** — this is what produces refresh tokens; the backend hard-fails without it (Task 4).
  - ❌ "Request user authorization (OAuth) during installation" — leave off.
  - Webhooks: **disabled** (uncheck Active).
  - Permissions — Repository: **Pull requests: Read-only**, **Issues: Read-only** (required by the timeline endpoint used for re-review detection, `sidepanel.js` `fetchPRReviews` enrichment), Metadata: Read-only (automatic). Nothing else. No org/account permissions.
  - Where can it be installed: **Only on this account**.
- [ ] **Install the App on the CruGlobal org**, scoped to selected repositories. The list must cover every repo staff review PRs on — review requests from uninstalled repos will NOT appear in the panel. Assign an owner for keeping this list current (or install org-wide; the read-only permissions bound the blast radius).
- [ ] **Generate a client secret** for the App → store in AWS Secrets Manager. Note: the App's **private key is NOT used** by this backend (user-to-server web flow needs only client id + secret; private keys are for server-to-server JWT flows). Don't generate one, or store it unused.
- [ ] **Google OAuth client** (already in a Cru-owned Google Cloud project): add `https://calendar-auth.cru.org/google/callback` as an **additional** authorized redirect URI alongside the existing workers.dev one. Do NOT remove the old one until decommission.
- [ ] **AWS via cru-terraform** (Task 7 documents exact requirements): Lambda (Node 20/22) + Function URL or HTTP API, DynamoDB table, Secrets Manager entries, DNS for `calendar-auth.cru.org`.
- [ ] **Cru Google Workspace publisher account** for the Chrome Web Store listing (Task 9), visibility restricted to the `@cru.org` domain.

---

### Task 1: Backend scaffold + token vault

**Files:**
- Create: `backend/package.json`
- Create: `backend/src/vault.js`
- Test: `backend/test/vault.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces: `memoryVault(now?) -> { get(key), put(key, value, ttlSeconds), delete(key) }` and `dynamoVault({ tableName, client, commands, now? })` with the same three async methods. `get` returns the stored **object** (not a JSON string) or `null`. All later backend tasks store/read via `env.vault`.

- [ ] **Step 1: Create the package manifest**

```json
{
  "name": "calendar-auth-backend",
  "private": true,
  "type": "module",
  "engines": { "node": ">=20" },
  "scripts": { "test": "node --test" }
}
```

Save as `backend/package.json`. No dependencies — AWS SDK is injected (see `dynamoVault` signature) and provided by the Lambda runtime in production.

- [ ] **Step 2: Write the failing tests**

```js
// backend/test/vault.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryVault, dynamoVault } from '../src/vault.js';

test('memoryVault: get returns stored object, delete removes it', async () => {
  const v = memoryVault();
  await v.put('google:abc', { refreshToken: 'r1' }, 60);
  assert.deepEqual(await v.get('google:abc'), { refreshToken: 'r1' });
  await v.delete('google:abc');
  assert.equal(await v.get('google:abc'), null);
});

test('memoryVault: entries expire after ttlSeconds', async () => {
  let t = 1_000_000;
  const v = memoryVault(() => t);
  await v.put('k', { a: 1 }, 60);
  t += 59_000;
  assert.deepEqual(await v.get('k'), { a: 1 });
  t += 2_000;
  assert.equal(await v.get('k'), null);
});

function fakeDynamo() {
  const sent = [];
  const store = new Map();
  class GetCommand { constructor(input) { this.type = 'Get'; this.input = input; } }
  class PutCommand { constructor(input) { this.type = 'Put'; this.input = input; } }
  class DeleteCommand { constructor(input) { this.type = 'Delete'; this.input = input; } }
  const client = {
    async send(cmd) {
      sent.push(cmd);
      if (cmd.type === 'Put') { store.set(cmd.input.Item.pk, cmd.input.Item); return {}; }
      if (cmd.type === 'Get') return { Item: store.get(cmd.input.Key.pk) };
      if (cmd.type === 'Delete') { store.delete(cmd.input.Key.pk); return {}; }
    },
  };
  return { client, sent, commands: { GetCommand, PutCommand, DeleteCommand } };
}

test('dynamoVault: round-trips values and sets an epoch-seconds TTL attribute', async () => {
  const { client, sent, commands } = fakeDynamo();
  const now = () => 1_700_000_000_000; // ms
  const v = dynamoVault({ tableName: 'auth-tokens', client, commands, now });
  await v.put('github:s1', { accessToken: 'a' }, 7776000);
  const put = sent.find(c => c.type === 'Put');
  assert.equal(put.input.TableName, 'auth-tokens');
  assert.equal(put.input.Item.pk, 'github:s1');
  assert.equal(put.input.Item.expiresAt, 1_700_000_000 + 7776000);
  assert.deepEqual(await v.get('github:s1'), { accessToken: 'a' });
  await v.delete('github:s1');
  assert.equal(await v.get('github:s1'), null);
});

test('dynamoVault: treats items past expiresAt as missing (TTL deletion lags)', async () => {
  const { client, commands } = fakeDynamo();
  let t = 1_700_000_000_000;
  const v = dynamoVault({ tableName: 't', client, commands, now: () => t });
  await v.put('k', { a: 1 }, 60);
  t += 61_000;
  assert.equal(await v.get('k'), null);
});
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `cd backend && node --test`
Expected: FAIL — cannot find module `../src/vault.js`.

- [ ] **Step 4: Implement the vault**

```js
// backend/src/vault.js
// Token vault: keys are "<provider>:<sessionToken>", values are plain objects.

export function memoryVault(now = () => Date.now()) {
  const store = new Map();
  return {
    async get(key) {
      const e = store.get(key);
      if (!e) return null;
      if (e.expiresAt && e.expiresAt <= now()) { store.delete(key); return null; }
      return e.value;
    },
    async put(key, value, ttlSeconds) {
      store.set(key, { value, expiresAt: now() + ttlSeconds * 1000 });
    },
    async delete(key) { store.delete(key); },
  };
}

// commands = { GetCommand, PutCommand, DeleteCommand } from @aws-sdk/lib-dynamodb,
// injected by the caller so this module (and its tests) have no AWS dependency.
export function dynamoVault({ tableName, client, commands, now = () => Date.now() }) {
  const { GetCommand, PutCommand, DeleteCommand } = commands;
  return {
    async get(key) {
      const res = await client.send(new GetCommand({ TableName: tableName, Key: { pk: key } }));
      const item = res.Item;
      if (!item) return null;
      // DynamoDB TTL deletion can lag by up to ~48h — enforce expiry on read.
      if (item.expiresAt && item.expiresAt * 1000 <= now()) return null;
      return JSON.parse(item.data);
    },
    async put(key, value, ttlSeconds) {
      await client.send(new PutCommand({
        TableName: tableName,
        Item: {
          pk: key,
          data: JSON.stringify(value),
          expiresAt: Math.floor(now() / 1000) + ttlSeconds,
        },
      }));
    },
    async delete(key) {
      await client.send(new DeleteCommand({ TableName: tableName, Key: { pk: key } }));
    },
  };
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd backend && node --test`
Expected: 4 pass.

- [ ] **Step 6: Commit**

```bash
git add backend/package.json backend/src/vault.js backend/test/vault.test.js
git commit -m "feat(backend): scaffold + token vault (memory + DynamoDB)"
```

---

### Task 2: Shared helpers, router, CORS/allowlist, /auth/complete

**Files:**
- Create: `backend/src/common.js`
- Create: `backend/src/html.js`
- Create: `backend/src/router.js`
- Test: `backend/test/router.test.js`

**Interfaces:**
- Consumes: `memoryVault` (tests only).
- Produces:
  - `common.js`: `getCookie(request, name)`, `escapeHtml(str)`, `authComplete(baseOrigin, params) -> Response(302)`, `authError(baseOrigin, message, provider) -> Response(302)`, `json(obj, status = 200) -> {body, status, headers}` (the handler-result shape `handlePost` wraps).
  - `router.js`: `handleRequest(request, env) -> Promise<Response>`. `env = { vault, waitUntil(promise), GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, EXTENSION_ID }`. GET handlers have signature `(request, url, env, corsOrigin, extId)`; POST bodies go through `handlePost(handler)` where `handler(body, request, url, env)` returns the `json()` shape. Tasks 3–5 export handlers imported here.
- Route table (Tasks 3–5 fill the imports; until then use the placeholder handlers defined below).

- [ ] **Step 1: Write the failing tests**

```js
// backend/test/router.test.js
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
  assert.match(await err.text(), /Sign-in failed/);
  assert.match(await err.text(), /denied &lt;b&gt;/); // HTML-escaped
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && node --test test/router.test.js`
Expected: FAIL — cannot find module `../src/router.js`.

- [ ] **Step 3: Implement `common.js`**

```js
// backend/src/common.js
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
  const query = new URLSearchParams(params).toString();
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
```

- [ ] **Step 4: Implement `html.js`** — the completion page, copied verbatim from the worker's `handleAuthComplete` (`worker/auth-token-exchange.js`), unchanged except the import:

```js
// backend/src/html.js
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
```

- [ ] **Step 5: Implement `router.js`** — port of the worker's `fetch` + `handlePost`, with the vault and `env.waitUntil` replacing KV and `ctx`. Until Tasks 3–5 land, stub the not-yet-written handlers with placeholders **in this file** so tests run; each later task replaces its placeholder import.

```js
// backend/src/router.js
import { json } from './common.js';
import { handleAuthComplete } from './html.js';

// Replaced by real imports in Tasks 3-5:
const notImplemented = () => new Response('Not implemented', { status: 501 });
const notImplementedPost = async () => json({ error: 'Not implemented' }, 501);
export const handlers = {
  google: { auth: notImplemented, callback: notImplemented, refresh: notImplementedPost },
  github: { auth: notImplemented, callback: notImplemented, retrieve: notImplementedPost },
  revoke: notImplementedPost,
};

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
  const extId = url.searchParams.get('ext_id')
    || getCookieHeaderValue(request, 'ext_id')
    || (corsOrigin ? corsOrigin.replace('chrome-extension://', '') : null);

  if (allowedExtIds.length && extId && !allowedExtIds.includes(extId)) {
    return new Response('Forbidden: unknown extension ID', { status: 403 });
  }

  const routes = {
    '/google/auth': handlers.google.auth,
    '/google/callback': handlers.google.callback,
    '/google/refresh': handlePost(handlers.google.refresh),
    '/github/auth': handlers.github.auth,
    '/github/callback': handlers.github.callback,
    '/github/retrieve': handlePost(handlers.github.retrieve),
    '/revoke': handlePost(handlers.revoke),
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
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `cd backend && node --test`
Expected: all pass (vault tests + 7 router tests).

- [ ] **Step 7: Commit**

```bash
git add backend/src/common.js backend/src/html.js backend/src/router.js backend/test/router.test.js
git commit -m "feat(backend): router with CORS allowlist and auth-complete page"
```

---

### Task 3: Google routes (port, behavior unchanged)

**Files:**
- Create: `backend/src/google.js`
- Modify: `backend/src/router.js` (replace google placeholders)
- Test: `backend/test/google.test.js`

**Interfaces:**
- Consumes: `common.js` helpers, `env.vault`, `env.waitUntil` — from Tasks 1–2.
- Produces: `handleGoogleAuth(request, url, env, corsOrigin, extId)`, `handleGoogleCallback(request, url, env, corsOrigin, extId)`, `handleGoogleRefresh(body, request, url, env)`. Vault value shape for `google:<sessionToken>`: `{ refreshToken: string, createdAt: number }`.

This is a port of the worker's three Google handlers (`worker/auth-token-exchange.js`, functions `handleGoogleAuth`, `handleGoogleCallback`, `handleGoogleRefresh`) with exactly three mechanical transforms — logic and status codes are already correct there (post-PR#8):
1. `env.AUTH_TOKENS.put(key, JSON.stringify(obj), { expirationTtl: 7776000 })` → `env.vault.put(key, obj, SESSION_TTL_SECONDS)`
2. `const stored = await env.AUTH_TOKENS.get(key)` + `JSON.parse(stored)` → `const stored = await env.vault.get(key)` (already an object)
3. `Response.json(x, { status, headers: new Headers() })` returns inside POST handlers → `json(x, status)` from `common.js`

- [ ] **Step 1: Write the failing tests**

```js
// backend/test/google.test.js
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
  assert.match(res.headers.get('Location'), /error=State\+mismatch/);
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && node --test test/google.test.js`
Expected: FAIL — routes return 501 from the placeholders.

- [ ] **Step 3: Implement `google.js`**

Open `worker/auth-token-exchange.js`, copy the three functions `handleGoogleAuth`, `handleGoogleCallback`, `handleGoogleRefresh` into `backend/src/google.js`, add the import line below, and apply the three transforms from this task's intro. The result must be exactly:

```js
// backend/src/google.js
import { getCookie, authComplete, authError, json, SESSION_TTL_SECONDS } from './common.js';

export async function handleGoogleAuth(_request, url, env, _corsOrigin, extId) {
  if (!extId) return new Response('Missing ext_id query parameter', { status: 400 });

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

export async function handleGoogleCallback(request, url, env, _corsOrigin, extId) {
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');

  if (!extId) return new Response('Missing extension ID', { status: 400 });
  if (error) return authError(url, error, 'google');

  const cookieState = getCookie(request, 'google_oauth_state');
  if (!state || !cookieState || state !== cookieState) {
    return authError(url, 'State mismatch - possible CSRF', 'google');
  }
  if (!code) return authError(url, 'Missing authorization code', 'google');

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: `${url.origin}/google/callback`,
    }),
  });

  if (!tokenRes.ok) return authError(url, 'Token exchange failed', 'google');
  const tokenData = await tokenRes.json();
  if (tokenData.error) {
    return authError(url, tokenData.error_description || tokenData.error, 'google');
  }
  if (!tokenData.refresh_token) {
    return authError(url, 'No refresh token received. Please revoke app access in Google Account settings and try again.', 'google');
  }

  try {
    const sessionToken = crypto.randomUUID();
    await env.vault.put(`google:${sessionToken}`, {
      refreshToken: tokenData.refresh_token,
      createdAt: Date.now(),
    }, SESSION_TTL_SECONDS);
    return authComplete(url, { session_token: sessionToken, provider: 'google' });
  } catch (e) {
    return authError(url, 'Failed to save session. Please try again.', 'google');
  }
}

export async function handleGoogleRefresh(body, _request, _url, env) {
  const { session_token } = body;
  if (!session_token) return json({ error: 'Missing session_token' }, 400);

  const stored = await env.vault.get(`google:${session_token}`);
  if (!stored) return json({ error: 'Session not found' }, 404);

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: stored.refreshToken,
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
      await env.vault.delete(`google:${session_token}`);
      return json({ error: 'invalid_grant' }, 401);
    }
    return json({ error: tokenData.error_description || tokenData.error }, 400);
  }
  if (!tokenRes.ok || !tokenData) return json({ error: 'Token refresh failed' }, 502);

  return json({ access_token: tokenData.access_token, expires_in: tokenData.expires_in });
}
```

- [ ] **Step 4: Wire into the router**

In `backend/src/router.js`, add at the top:

```js
import { handleGoogleAuth, handleGoogleCallback, handleGoogleRefresh } from './google.js';
```

and replace the google entries in `handlers`:

```js
  google: { auth: handleGoogleAuth, callback: handleGoogleCallback, refresh: handleGoogleRefresh },
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd backend && node --test`
Expected: all pass, including Task 2's router tests (unchanged behavior).

- [ ] **Step 6: Commit**

```bash
git add backend/src/google.js backend/src/router.js backend/test/google.test.js
git commit -m "feat(backend): port Google OAuth routes"
```

---

### Task 4: GitHub App routes (user-to-server, refresh + rotation)

**Files:**
- Create: `backend/src/github.js`
- Modify: `backend/src/router.js` (replace github placeholders)
- Test: `backend/test/github.test.js`

**Interfaces:**
- Consumes: `common.js` helpers, `env.vault` — from Tasks 1–2.
- Produces: `handleGitHubAuth(request, url, env, corsOrigin, extId)`, `handleGitHubCallback(request, url, env, corsOrigin, extId)`, `handleGitHubRetrieve(body, request, url, env)`. Vault value shape for `github:<sessionToken>`: `{ accessToken, accessTokenExpiresAt (ms epoch), refreshToken, refreshTokenExpiresAt (ms epoch), createdAt }`.

Behavior changes vs the old OAuth-app flow:
- No `scope` parameter on the authorize URL (GitHub Apps define permissions on the App; a `scope` param is ignored/invalid).
- The token exchange returns `expires_in` (~28800 s) and `refresh_token` + `refresh_token_expires_in` (~6 months) **because "Expire user authorization tokens" is enabled on the App** (Phase 0). If `refresh_token` is missing, fail the callback loudly — it means that App setting is off.
- `/github/retrieve` refreshes when the access token is within 5 minutes of expiry. GitHub **rotates** the refresh token on every use, so the new bundle is written back. On refresh error, re-read the vault first: a concurrent request may have refreshed already (the extension's background poll and sidepanel can race) — if the stored refresh token changed, serve the new access token instead of killing the session.

- [ ] **Step 1: Write the failing tests**

```js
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
  assert.match(decodeURIComponent(res.headers.get('Location')),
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && node --test test/github.test.js`
Expected: FAIL — 501 placeholders.

- [ ] **Step 3: Implement `github.js`**

```js
// backend/src/github.js
import { getCookie, authComplete, authError, json, SESSION_TTL_SECONDS } from './common.js';

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const TOKEN_URL = 'https://github.com/login/oauth/access_token';

export async function handleGitHubAuth(_request, url, env, _corsOrigin, extId) {
  if (!extId) return new Response('Missing ext_id query parameter', { status: 400 });

  const state = crypto.randomUUID();
  // GitHub Apps define permissions on the App itself — no scope parameter.
  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: `${url.origin}/github/callback`,
    state,
  });

  const headers = new Headers({
    Location: `https://github.com/login/oauth/authorize?${params}`,
  });
  headers.append('Set-Cookie', `github_oauth_state=${state}; HttpOnly; Secure; SameSite=Lax; Max-Age=600; Path=/`);
  headers.append('Set-Cookie', `ext_id=${extId}; HttpOnly; Secure; SameSite=Lax; Max-Age=600; Path=/`);
  return new Response(null, { status: 302, headers });
}

function tokenBundle(tokenData, createdAt) {
  return {
    accessToken: tokenData.access_token,
    accessTokenExpiresAt: Date.now() + tokenData.expires_in * 1000,
    refreshToken: tokenData.refresh_token,
    refreshTokenExpiresAt: Date.now() + tokenData.refresh_token_expires_in * 1000,
    createdAt,
  };
}

export async function handleGitHubCallback(request, url, env, _corsOrigin, extId) {
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');

  if (!extId) return new Response('Missing extension ID', { status: 400 });
  if (error) return authError(url, url.searchParams.get('error_description') || error, 'github');

  const cookieState = getCookie(request, 'github_oauth_state');
  if (!state || !cookieState || state !== cookieState) {
    return authError(url, 'State mismatch - possible CSRF', 'github');
  }
  if (!code) return authError(url, 'Missing authorization code', 'github');

  const tokenRes = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
    }),
  });

  if (!tokenRes.ok) return authError(url, 'Token exchange failed', 'github');
  const tokenData = await tokenRes.json();
  if (tokenData.error) {
    return authError(url, tokenData.error_description || tokenData.error, 'github');
  }
  if (!tokenData.refresh_token) {
    return authError(url,
      'GitHub App did not return a refresh token — enable "Expire user authorization tokens" in the App settings.',
      'github');
  }

  try {
    const sessionToken = crypto.randomUUID();
    await env.vault.put(`github:${sessionToken}`, tokenBundle(tokenData, Date.now()), SESSION_TTL_SECONDS);
    return authComplete(url, { session_token: sessionToken, provider: 'github' });
  } catch (e) {
    return authError(url, 'Failed to save session. Please try again.', 'github');
  }
}

export async function handleGitHubRetrieve(body, _request, _url, env) {
  const { session_token } = body;
  if (!session_token) return json({ error: 'Missing session_token' }, 400);

  const key = `github:${session_token}`;
  const stored = await env.vault.get(key);
  if (!stored) return json({ error: 'Session not found' }, 404);

  if (stored.accessTokenExpiresAt - Date.now() > REFRESH_MARGIN_MS) {
    return json({ access_token: stored.accessToken });
  }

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

  let tokenData = null;
  try { tokenData = await tokenRes.json(); } catch {}

  if (tokenData && tokenData.error) {
    // GitHub rotates refresh tokens on use — a concurrent request may have
    // refreshed first, invalidating ours. Serve the winner's token if so.
    const latest = await env.vault.get(key);
    if (latest && latest.refreshToken !== stored.refreshToken) {
      return json({ access_token: latest.accessToken });
    }
    await env.vault.delete(key);
    return json({ error: tokenData.error }, 401);
  }
  if (!tokenRes.ok || !tokenData || !tokenData.access_token) {
    return json({ error: 'Token refresh failed' }, 502);
  }

  const updated = tokenBundle(tokenData, stored.createdAt);
  await env.vault.put(key, updated, SESSION_TTL_SECONDS);
  return json({ access_token: updated.accessToken });
}
```

- [ ] **Step 4: Wire into the router**

In `backend/src/router.js`, add:

```js
import { handleGitHubAuth, handleGitHubCallback, handleGitHubRetrieve } from './github.js';
```

and replace the github entries in `handlers`:

```js
  github: { auth: handleGitHubAuth, callback: handleGitHubCallback, retrieve: handleGitHubRetrieve },
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd backend && node --test`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add backend/src/github.js backend/src/router.js backend/test/github.test.js
git commit -m "feat(backend): GitHub App user-to-server flow with refresh rotation"
```

---

### Task 5: Revoke route

**Files:**
- Create: `backend/src/revoke.js`
- Modify: `backend/src/router.js` (replace revoke placeholder; remove the now-unused `notImplemented`/`notImplementedPost` stubs and the `handlers` indirection if all placeholders are gone — inline the imported handlers directly into `routes`)
- Test: `backend/test/revoke.test.js`

**Interfaces:**
- Consumes: `env.vault`, `env.waitUntil` (Tasks 1–2); github vault shape (Task 4); google vault shape (Task 3).
- Produces: `handleRevoke(body, request, url, env)`.

Google revocation is unchanged from the worker (POST to Google's revoke endpoint, kept alive via `env.waitUntil`). GitHub revocation is NEW behavior: GitHub App user tokens are revoked by deleting the user's grant — `DELETE https://api.github.com/applications/{client_id}/grant` with Basic auth (`client_id:client_secret`) and the access token in the JSON body.

- [ ] **Step 1: Write the failing tests**

```js
// backend/test/revoke.test.js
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && node --test test/revoke.test.js`
Expected: FAIL — 501 placeholder.

- [ ] **Step 3: Implement `revoke.js`**

```js
// backend/src/revoke.js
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
```

- [ ] **Step 4: Wire into the router and remove the placeholder scaffolding**

In `backend/src/router.js`: import `handleRevoke` from `./revoke.js`; delete `notImplemented`, `notImplementedPost`, and the exported `handlers` object; build `routes` directly from the imported handlers:

```js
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
```

- [ ] **Step 5: Run the full suite**

Run: `cd backend && node --test`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add backend/src/revoke.js backend/src/router.js backend/test/revoke.test.js
git commit -m "feat(backend): revoke route with GitHub App grant deletion"
```

---

### Task 6: Lambda adapter

**Files:**
- Create: `backend/lambda.js`
- Test: `backend/test/lambda.test.js`

**Interfaces:**
- Consumes: `handleRequest(request, env)` (Task 2), `dynamoVault` (Task 1).
- Produces: `handler(event)` — the Lambda entry point (handler string: `lambda.handler`), plus exported-for-test `eventToRequest(event, baseUrl)` and `responseToResult(response)`. Expects Lambda **Function URL / API Gateway HTTP API payload v2**.

Payload-v2 facts the adapter must handle (these are the bugs waiting to happen):
- Request cookies arrive in `event.cookies` (array of `"k=v"` strings), NOT in a `cookie` header — must be reassembled or the OAuth state check always fails.
- Multiple response Set-Cookie headers must go in the result's `cookies` array (a plain `headers` object can only hold one).
- `PUBLIC_BASE_URL` env var (e.g. `https://calendar-auth.cru.org`) is the source of truth for the request origin — the OAuth `redirect_uri` values are built from `url.origin`, and trusting forwarded Host headers would let a spoofed Host poison them.
- Lambda freezes the moment the handler returns — `waitUntil` promises must be flushed (awaited) before returning, or revocations silently die (same bug PR #8 fixed on Cloudflare).

- [ ] **Step 1: Write the failing tests**

```js
// backend/test/lambda.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eventToRequest, responseToResult } from '../lambda.js';

const BASE = 'https://calendar-auth.cru.org';

function v2Event(overrides = {}) {
  return {
    rawPath: '/github/callback',
    rawQueryString: 'state=s&code=c',
    cookies: ['github_oauth_state=s', 'ext_id=abc'],
    headers: { 'user-agent': 'x' },
    requestContext: { http: { method: 'GET' }, domainName: 'ignored.lambda-url.aws' },
    body: null,
    isBase64Encoded: false,
    ...overrides,
  };
}

test('eventToRequest: builds URL from PUBLIC_BASE_URL and reassembles cookies', () => {
  const req = eventToRequest(v2Event(), BASE);
  assert.equal(req.url, `${BASE}/github/callback?state=s&code=c`);
  assert.equal(req.method, 'GET');
  assert.equal(req.headers.get('cookie'), 'github_oauth_state=s; ext_id=abc');
});

test('eventToRequest: POST body and content-type survive', async () => {
  const req = eventToRequest(v2Event({
    rawPath: '/google/refresh', rawQueryString: '', cookies: [],
    requestContext: { http: { method: 'POST' }, domainName: 'x' },
    headers: { 'content-type': 'application/json', origin: 'chrome-extension://abc' },
    body: '{"session_token":"s1"}',
  }), BASE);
  assert.equal(req.method, 'POST');
  assert.deepEqual(await req.json(), { session_token: 's1' });
  assert.equal(req.headers.get('origin'), 'chrome-extension://abc');
});

test('eventToRequest: decodes base64-encoded bodies', async () => {
  const req = eventToRequest(v2Event({
    rawPath: '/revoke', rawQueryString: '', cookies: [],
    requestContext: { http: { method: 'POST' }, domainName: 'x' },
    headers: { 'content-type': 'application/json' },
    body: Buffer.from('{"a":1}').toString('base64'),
    isBase64Encoded: true,
  }), BASE);
  assert.deepEqual(await req.json(), { a: 1 });
});

test('responseToResult: splits multiple Set-Cookie into cookies array', async () => {
  const headers = new Headers({ Location: 'https://github.com/login/oauth/authorize?x=1' });
  headers.append('Set-Cookie', 'github_oauth_state=s; HttpOnly');
  headers.append('Set-Cookie', 'ext_id=abc; HttpOnly');
  const result = await responseToResult(new Response(null, { status: 302, headers }));
  assert.equal(result.statusCode, 302);
  assert.equal(result.headers.location, 'https://github.com/login/oauth/authorize?x=1');
  assert.deepEqual(result.cookies, ['github_oauth_state=s; HttpOnly', 'ext_id=abc; HttpOnly']);
  assert.equal('set-cookie' in result.headers, false);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && node --test test/lambda.test.js`
Expected: FAIL — cannot find module `../lambda.js`.

- [ ] **Step 3: Implement `lambda.js`**

```js
// backend/lambda.js
// AWS Lambda entry point (Function URL / API Gateway HTTP API, payload v2).
// AWS SDK modules are provided by the Lambda Node runtime — the only place
// they are imported; core modules receive them by injection.
import { handleRequest } from './src/router.js';
import { dynamoVault } from './src/vault.js';

let vaultPromise = null;
async function getVault() {
  if (!vaultPromise) {
    vaultPromise = (async () => {
      const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
      const { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand } =
        await import('@aws-sdk/lib-dynamodb');
      const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
      return dynamoVault({
        tableName: process.env.AUTH_TOKENS_TABLE,
        client,
        commands: { GetCommand, PutCommand, DeleteCommand },
      });
    })();
  }
  return vaultPromise;
}

export function eventToRequest(event, baseUrl) {
  const method = event.requestContext.http.method;
  const qs = event.rawQueryString ? `?${event.rawQueryString}` : '';
  const url = `${baseUrl}${event.rawPath}${qs}`;

  const headers = new Headers();
  for (const [k, v] of Object.entries(event.headers || {})) headers.set(k, v);
  // Payload v2 moves request cookies out of the headers into event.cookies.
  if (event.cookies && event.cookies.length) headers.set('cookie', event.cookies.join('; '));

  let body;
  if (event.body != null && method !== 'GET' && method !== 'HEAD') {
    body = event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body;
  }
  return new Request(url, { method, headers, body });
}

export async function responseToResult(response) {
  const headers = {};
  for (const [k, v] of response.headers.entries()) {
    if (k.toLowerCase() !== 'set-cookie') headers[k] = v;
  }
  return {
    statusCode: response.status,
    headers,
    cookies: response.headers.getSetCookie(),
    body: await response.text(),
  };
}

export async function handler(event) {
  const baseUrl = process.env.PUBLIC_BASE_URL;
  if (!baseUrl) throw new Error('PUBLIC_BASE_URL env var is required');

  const pending = [];
  const env = {
    vault: await getVault(),
    waitUntil: (p) => pending.push(Promise.resolve(p).catch(() => {})),
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID,
    GITHUB_CLIENT_SECRET: process.env.GITHUB_CLIENT_SECRET,
    EXTENSION_ID: process.env.EXTENSION_ID || '',
  };

  const response = await handleRequest(eventToRequest(event, baseUrl), env);
  const result = await responseToResult(response);
  // Lambda freezes on return — flush background work (revocations) first.
  await Promise.all(pending);
  return result;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd backend && node --test`
Expected: all pass (the adapter tests import `lambda.js` but never call `getVault`, so the missing AWS SDK locally is fine).

- [ ] **Step 5: Commit**

```bash
git add backend/lambda.js backend/test/lambda.test.js
git commit -m "feat(backend): Lambda adapter for payload v2 with cookie and waitUntil handling"
```

---

### Task 7: Deployment spec for the infra team

**Files:**
- Create: `backend/DEPLOY.md`

**Interfaces:**
- Consumes: everything Tasks 1–6 produced (env var names, table schema, handler path).
- Produces: the document cru-terraform work is built from.

- [ ] **Step 1: Write `backend/DEPLOY.md`** with exactly this content (substitute the real domain if it differs):

```markdown
# Backend Deployment Spec (for cru-terraform)

## Lambda
- Runtime: Node.js 20.x or 22.x. Handler: `lambda.handler`. Package: zip of `backend/` (no node_modules needed — zero dependencies; AWS SDK v3 comes from the runtime).
- Front with a Function URL or API Gateway HTTP API using **payload format v2** (the adapter depends on v2's `rawPath`/`cookies` fields).
- Memory 256 MB, timeout 15 s is ample (all routes are single upstream HTTP calls).
- Domain: `https://calendar-auth.cru.org` → the Function URL / API. TLS via ACM.

## Environment variables
| Name | Value | Source |
|---|---|---|
| `PUBLIC_BASE_URL` | `https://calendar-auth.cru.org` | terraform var (REQUIRED — OAuth redirect URIs are built from it; the adapter refuses to run without it) |
| `AUTH_TOKENS_TABLE` | DynamoDB table name | terraform |
| `GOOGLE_CLIENT_ID` | existing Cru-owned Google OAuth client | Secrets Manager |
| `GOOGLE_CLIENT_SECRET` | rotate at cutover (old value lived in personal Cloudflare secrets) | Secrets Manager |
| `GITHUB_CLIENT_ID` | the new CruGlobal GitHub App | Secrets Manager |
| `GITHUB_CLIENT_SECRET` | the new CruGlobal GitHub App | Secrets Manager |
| `EXTENSION_ID` | empty until the Web Store publish pins the extension ID, then that ID | terraform var |

## DynamoDB table
- Partition key: `pk` (String). No sort key. On-demand capacity.
- Attributes written: `pk`, `data` (String, JSON), `expiresAt` (Number, epoch **seconds**).
- Enable TTL on attribute `expiresAt`. (Code also enforces expiry on read; TTL lag is fine.)
- Contents are OAuth refresh/access tokens — encrypt at rest (default SSE is fine), restrict IAM to this Lambda's role: `dynamodb:GetItem`, `PutItem`, `DeleteItem` on this table only.

## OAuth provider config (matching registrations)
- Google client: authorized redirect URI `https://calendar-auth.cru.org/google/callback`.
- GitHub App: callback URL `https://calendar-auth.cru.org/github/callback`; "Expire user
  authorization tokens" enabled; permissions Pull requests: Read-only, Issues: Read-only,
  Metadata: Read-only; installed on the CruGlobal repos staff review.

## Smoke test after deploy
- `curl -s https://calendar-auth.cru.org/auth/complete?provider=google` → HTML "Connected" page.
- `curl -s -X POST https://calendar-auth.cru.org/google/refresh -H 'Origin: chrome-extension://smoketest' -H 'Content-Type: application/json' -d '{"session_token":"nonexistent"}'` → `404 {"error":"Session not found"}`.
- `curl -s -X POST https://calendar-auth.cru.org/google/refresh -H 'Content-Type: application/json' -d '{}'` → `403` (origin check).
- Full flow: open `https://calendar-auth.cru.org/google/auth?ext_id=smoketest` in a browser → Google consent → lands on "Connected to Google Calendar!" page.
```

- [ ] **Step 2: Verify the spec matches the code**

Grep for each env var in the backend to confirm names match: `grep -rn "process.env" backend/lambda.js`. Expected: exactly `PUBLIC_BASE_URL`, `AUTH_TOKENS_TABLE`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `EXTENSION_ID`.

- [ ] **Step 3: Commit**

```bash
git add backend/DEPLOY.md
git commit -m "docs(backend): deployment spec for cru-terraform"
```

---

### Task 8: Extension repoint + docs

**Files:**
- Modify: `background.js` (line 2, `WORKER_URL`)
- Modify: `manifest.json` (host_permissions, version)
- Modify: `CLAUDE.md` (architecture notes)

**Interfaces:**
- Consumes: the deployed backend URL (Task 7 / Phase 0). The extension's message contract with the backend is unchanged — no other extension code changes.
- Produces: an extension build pointed at Cru AWS. **This lands on the migration branch and merges only at cutover (Task 9)** — merging early bricks auth for current users, since the AWS backend won't hold their sessions.

- [ ] **Step 1: Update `background.js`**

Replace:

```js
const WORKER_URL = 'https://auth-token-exchange.dr-bizz.workers.dev';
```

with:

```js
const WORKER_URL = 'https://calendar-auth.cru.org';
```

- [ ] **Step 2: Update `manifest.json`**

Replace the host permission `"https://auth-token-exchange.dr-bizz.workers.dev/*"` with `"https://calendar-auth.cru.org/*"`, and bump `"version"` to `"9.0"` (major: users must re-authenticate GitHub).

- [ ] **Step 3: Verify no stale references**

Run: `grep -rn "workers.dev" background.js sidepanel.js manifest.json README.md CLAUDE.md`
Expected: no matches (docs/superpowers history files are fine).

- [ ] **Step 4: Update `CLAUDE.md`**

In the architecture/config sections: replace mentions of "Cloudflare Worker" / `wrangler` with the AWS backend (`backend/` directory, Lambda + DynamoDB, deployed via cru-terraform per `backend/DEPLOY.md`), note the GitHub identity is a CruGlobal-owned GitHub App (user-to-server; permissions: Pull requests read, Issues read, Metadata read; no `repo` scope), and note GitHub access tokens now expire ~8 h and are auto-refreshed server-side via `/github/retrieve`. Update the "Worker URL" bullet to name `https://calendar-auth.cru.org` and `PUBLIC_BASE_URL`.

- [ ] **Step 5: Syntax check and commit**

```bash
node --check background.js
ruby -rjson -e "JSON.parse(File.read('manifest.json')); puts 'manifest ok'"
git add background.js manifest.json CLAUDE.md
git commit -m "feat!: repoint extension at Cru AWS auth backend"
```

---

### Task 9: Cutover & decommission runbook

**Files:**
- Create: `docs/CUTOVER.md`

- [ ] **Step 1: Write `docs/CUTOVER.md`** with exactly this content:

```markdown
# Cutover Runbook — Cloudflare/personal → Cru AWS + GitHub App

Sequence matters. Do not skip ahead.

## Stage 1 — Deploy (old system keeps running)
- [ ] cru-terraform applied per backend/DEPLOY.md; smoke tests pass.
- [ ] Google client has BOTH redirect URIs (workers.dev + calendar-auth.cru.org).
- [ ] GitHub App registered + installed on the org (see plan Phase 0).
- [ ] End-to-end test with an unpacked extension build from the migration branch:
      Google sign-in, GitHub connect, PRs listed (private CruGlobal repo included),
      sign-out removes the Google grant, disconnect removes the GitHub App grant
      (check github.com/settings/apps/authorizations).

## Stage 2 — Ship
- [ ] Merge the migration branch (extension now points at calendar-auth.cru.org).
- [ ] Publish to Chrome Web Store under the Cru Workspace publisher, visibility
      restricted to @cru.org. Record the published extension ID.
- [ ] Set EXTENSION_ID env var on the Lambda to that ID (locks the backend to the
      published extension). Unpacked dev installs now need their ID appended
      (comma-separated) or a temporarily empty value.
- [ ] Announce to users: install from the Web Store, remove the unpacked version,
      sign in to Google and GitHub again (one-time; sessions do not migrate).

## Stage 3 — Decommission (after users have migrated; give it ~2 weeks)
- [ ] Delete the Cloudflare Worker and the AUTH_TOKENS KV namespace
      (destroys all old refresh/access tokens server-side).
- [ ] Delete the old personal GitHub OAuth app (revokes every token it issued).
- [ ] Remove the workers.dev redirect URI from the Google client.
- [ ] Rotate GOOGLE_CLIENT_SECRET (console → new secret → update Secrets Manager →
      redeploy Lambda → delete old secret). Rotate AFTER the worker is gone — the
      old worker needs the old secret until then.
- [ ] Delete worker/ and worker-related docs from the repo; remove the repo's
      Cloudflare references (README, CLAUDE.md).
- [ ] Optional: make the repo private (staff install from the Web Store now,
      so repo access is no longer needed for installs).
```

- [ ] **Step 2: Commit**

```bash
git add docs/CUTOVER.md
git commit -m "docs: cutover and decommission runbook"
```

---

## Self-Review Notes

- **Spec coverage:** GitHub App (org-owned, fine-grained, user-to-server, selected repos) → Phase 0 + Task 4. Backend on Cru AWS via cru-terraform → Tasks 1–7. `scope: 'repo'` removal → Task 4. Vault stores refresh token, not long-lived token → Task 4. KV → DynamoDB → Task 1. Secrets to Secrets Manager + rotation → Task 7 + Task 9 Stage 3. Worker URL repoint → Task 8. Domain-restricted Web Store publish → Task 9 Stage 2. App private key → deliberately unused (Phase 0 note).
- **Known deviations from Cru's wording, on purpose:** "the vault stores a refresh token rather than a long-lived access token" — the vault stores the refresh token AND the current short-lived access token with its expiry, so `/github/retrieve` can serve the common case without a round trip to GitHub. The refresh token is still the only long-lived credential.
- **Sequencing hazard flagged:** Task 8 must not merge before Stage 2 of the runbook.
- **Type consistency check:** vault method signatures, `json()` result shape, handler signatures, and the `github:` bundle fields are used identically across Tasks 1–6.
