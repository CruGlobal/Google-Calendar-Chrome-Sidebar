# Cutover Runbook — Cloudflare/personal → Cru AWS + GitHub App

Sequence matters. Do not skip ahead.

## Stage 1 — Deploy (old system keeps running)
- [ ] cru-terraform applied per backend/DEPLOY.md; smoke tests pass.
- [ ] Google client has BOTH redirect URIs (workers.dev + calendar-auth.cru.org).
- [ ] GitHub App registered + installed on the org (see plan Phase 0).
- [ ] End-to-end test with an unpacked extension build from the migration branch:
      Google sign-in, GitHub connect, PRs listed (private CruGlobal repo included),
      sign-out removes the Google grant, disconnect removes the GitHub App grant
      (check github.com/settings/apps/authorizations). Also verify disconnect ALSO
      removes the grant after >8h idle (expired access token path — the backend
      must refresh before revoking, not just silently fail the grant DELETE).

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
- [ ] Delete worker/ and worker-related docs from the repo; update README.md's architecture/auth narrative (still describes the Cloudflare worker + repo-scope OAuth) and remove the repo's remaining Cloudflare references (CLAUDE.md is already updated).
- [ ] Optional: make the repo private (staff install from the Web Store now,
      so repo access is no longer needed for installs).
