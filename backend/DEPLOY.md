# Backend Deployment Spec (for cru-terraform)

## Lambda
- Runtime: Node.js 20.x or 22.x. Handler: `lambda.handler`. Package: zip of `backend/` (no node_modules needed — zero dependencies; AWS SDK v3 comes from the runtime).
- Front with a Function URL or API Gateway HTTP API using **payload format v2** (the adapter depends on v2's `rawPath`/`cookies` fields).
- Memory 256 MB, timeout 15 s is ample (all routes are single upstream HTTP calls).
- Domain: Lambda Function URLs don't support custom domains natively, so prefer
  **API Gateway HTTP API (payload format v2) with a custom domain** (`https://calendar-auth.cru.org`,
  TLS via ACM) as the primary path — it maps directly to the Lambda with v2 payloads
  and needs no extra header handling.
  **Warning:** if a Function URL is fronted with CloudFront instead, the distribution
  MUST forward all headers — including `Cookie` and `Origin` — and disable caching,
  or the OAuth state-cookie checks and the extension's CORS POSTs will fail.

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
