# Backend Deployment (cru-terraform)

Infrastructure lives in the **cru-terraform** monorepo at
`applications/calendar-auth/` — a single Terraform root, single environment
(no stage): Lambda via the `aws/lambda/app` module (container image), API
Gateway HTTP API (**payload format v2** — the adapter depends on v2's
`rawPath`/`cookies` fields) with a custom domain on the `*.cru.org` wildcard
cert, DynamoDB token vault, Route53 alias, ECR repo. Atlantis plans on PR;
humans apply.

- Base URL: `https://calendar-auth.cru.org` (function `calendar-auth-prod-api`)

## Packaging & deploy

Container image, built from `backend/Dockerfile` (AWS `nodejs:22` base +
CruGlobal `secrets-lambda-extension`). No zip, no node_modules — the AWS SDK
comes from the base image. Deploys run via the **Deploy Backend** GitHub
Action (`.github/workflows/deploy-backend.yml`, manual dispatch): tests →
build → push to the `calendar-auth` ECR repo → `aws lambda
update-function-code`. Requires repo variable `AWS_DEPLOY_ROLE_ARN`
(GitHub-OIDC-assumable role with ECR push + Lambda update on
`calendar-auth-prod-api`).

## Environment variables

Non-secret config is set in terraform (`lambda.tf` `environment`):

| Name | Value |
|---|---|
| `PUBLIC_BASE_URL` | `https://calendar-auth.cru.org` (REQUIRED — OAuth redirect URIs are built from it; the adapter refuses to run without it) |
| `AUTH_TOKENS_TABLE` | DynamoDB table name (wired from the table resource) |
| `EXTENSION_ID` | empty until the Web Store publish pins the extension ID, then that ID |

Secrets are **not in terraform**. Create them with the Cru CLI; the
secrets-lambda-extension injects everything under `/ecs/calendar-auth/prod/`
into the runtime env at cold start (env var name = last path segment):

```
cru application secrets create   # for each of:
  GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET   # existing Cru-owned Google OAuth client
                                           # (rotate the secret at cutover — old value
                                           # lived in personal Cloudflare secrets)
  GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET   # the CruGlobal GitHub App
```

Gotcha: SSM-injected values are exported *after* the plain `environment` map,
so a same-named secret silently shadows a terraform env var — keep the two
sets disjoint.

## DynamoDB table (managed by terraform, for reference)

- Partition key: `pk` (String). No sort key. On-demand capacity.
- Attributes written: `pk`, `data` (String, JSON), `expiresAt` (Number, epoch **seconds**).
- TTL enabled on `expiresAt`. (Code also enforces expiry on read; TTL lag is fine.)
- Contents are OAuth refresh/access tokens — IAM is restricted to this Lambda's
  role: `dynamodb:GetItem`, `PutItem`, `DeleteItem` on this table only.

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

Since there is no stage environment, do the pre-cutover E2E (docs/CUTOVER.md
Stage 1) against this production backend with an unpacked extension build
**before** publishing the extension — the backend can be live and tested while
all users are still on the old Cloudflare worker.
