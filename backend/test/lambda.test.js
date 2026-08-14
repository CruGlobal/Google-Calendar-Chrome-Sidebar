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
