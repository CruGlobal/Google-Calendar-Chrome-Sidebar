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
