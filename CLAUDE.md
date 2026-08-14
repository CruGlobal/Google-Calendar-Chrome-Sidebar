# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Google Calendar Side Panel — a Manifest V3 Chrome extension (also works in Brave/Edge) that displays Google Calendar events in the browser side panel and tracks GitHub PRs awaiting review. No build step, no dependencies, no package.json. Pure vanilla JavaScript, HTML, and CSS.

## Development Workflow

1. Load the extension unpacked at `chrome://extensions` (or `brave://extensions`) with developer mode enabled
2. Edit files directly — there is no build, transpile, or bundle step
3. Reload the extension in the extensions page to pick up changes
4. No test framework or linter is configured

## Architecture

**Four source files + one backend:**

- **`background.js`** (service worker) — OAuth coordination (opens backend auth URLs, watches tab URLs via `chrome.tabs.onUpdated` for `/auth/complete` redirects), token lifecycle management (caching access tokens locally, refreshing via the backend, deduplicating concurrent refreshes), background alarms (badge update, event refresh, notification checks, PR polling every 10 min), and message handling between sidepanel and APIs.

- **`sidepanel.js`** — All UI logic: fetches events from Google Calendar API v3 and PRs from GitHub REST API, renders mini calendar, timeline, event cards, day summary, RSVP handling, PR review cards, PR detail slide-out, meeting alerts. Manages preferences via `localStorage`. Polls PRs every 2 minutes when panel is open.

- **`sidepanel.html`** — Markup and embedded CSS (light/dark themes via CSS variables, animations, responsive layout). All styles are inline in a single `<style>` tag.

- **`backend/`** — The auth backend, deployed to Cru AWS (Lambda + DynamoDB) via cru-terraform per `backend/DEPLOY.md`. Runtime-agnostic core in `backend/src/` behind a thin Lambda entry point (`backend/lambda.js`, handler `lambda.handler`, fronted by a Function URL or HTTP API using payload format v2). Same routes and error contract as the legacy worker: `/google/auth`, `/google/callback`, `/google/refresh`, `/github/auth`, `/github/callback`, `/github/retrieve`, `/revoke`, `/auth/complete`. Stores Google refresh tokens and GitHub tokens (access + rotating refresh token) in a DynamoDB table with TTL, with client credentials in Secrets Manager. Returns opaque session tokens to the extension. CORS restricted to allowlisted extension origins via `EXTENSION_ID`. (A legacy `worker/auth-token-exchange.js` Cloudflare Worker still exists in this branch for reference; it is removed at cutover once the AWS backend is live.)

**Data flow:**
- **Calendar:** User clicks Sign In → background.js opens tab to the backend's `/google/auth` → backend redirects to Google consent → Google redirects back to the backend's `/google/callback` → backend exchanges code for tokens, stores refresh token in DynamoDB → backend redirects to its own `/auth/complete` page with session token in query params → extension's top-level `chrome.tabs.onUpdated` listener detects the `/auth/complete` URL, extracts session token, then calls `/google/refresh` to get an access token → sidepanel.js calls Google Calendar API directly with cached access token → renders UI. Access token refreshed via the backend every 55 minutes.
- **GitHub PRs:** User clicks Connect GitHub → same tab-based flow through the backend, authorizing a CruGlobal-owned GitHub App (user-to-server flow; no OAuth `scope` param — permissions are fixed on the App itself) → backend redirects to `/auth/complete` with session token → extension extracts session token via `chrome.tabs.onUpdated` → sidepanel.js retrieves access token from the backend on panel open, caches in memory → fetches from GitHub Search API → enriches with PR details, reviews, and timeline → renders PR cards. GitHub access tokens expire after ~8 hours; `/github/retrieve` transparently refreshes them server-side using a rotating ~6-month refresh token stored in DynamoDB, so the extension never has to re-authenticate for this. background.js handles 10-min background polling, desktop notifications for new review requests, and badge updates.

## Key Configuration

- **Backend URL** is defined in `background.js` line 2 (`WORKER_URL`) as `https://calendar-auth.cru.org`. Must match the Lambda's `PUBLIC_BASE_URL` environment variable — OAuth redirect URIs are built from it.
- **Backend environment variables** (Lambda, provisioned via terraform / Secrets Manager per `backend/DEPLOY.md`): `PUBLIC_BASE_URL`, `AUTH_TOKENS_TABLE`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `EXTENSION_ID` — the Chrome extension ID(s) allowlisted for CORS and redirect URLs
- **Permissions** in `manifest.json`: `sidePanel`, `storage`, `tabs`, `alarms`, `notifications`
- **Host permissions**: `googleapis.com`, `api.github.com`, backend domain
- **Google OAuth scopes**: `calendar.events` (read/write + RSVP) and `calendar.readonly` (list calendars)
- **GitHub identity**: a CruGlobal-owned GitHub App (user-to-server auth flow), not a classic OAuth App. Permissions are fixed on the App: Pull requests (Read-only), Issues (Read-only), Metadata (Read-only). No `repo` scope, and the authorize URL carries no `scope` param — access is governed by which repos the App is installed on, not a requested scope.

## Auth Token Lifecycle

**Google:** Authorization code flow via the backend. Backend exchanges code for access token + refresh token. Refresh token stored server-side in DynamoDB (90-day TTL). Access token cached locally in `chrome.storage.local` with timestamp. Background alarm refreshes at 55 minutes via `POST /google/refresh` to the backend. On 401 API response, `tryReAuth()` attempts refresh via the backend. On 401/404 from the backend (session expired), local session is cleared and user must re-authenticate.

**GitHub:** Authorization code flow via the same backend, against the CruGlobal GitHub App. Backend exchanges code for a short-lived (~8 h) access token plus a rotating refresh token (~6-month validity), storing both in DynamoDB. Extension stores opaque session token locally. Access token retrieved from the backend on panel open (`/github/retrieve` transparently refreshes it server-side if expired), cached in memory for the session. On 401 from any GitHub API call, token is cleared and user is prompted to reconnect.

**Session tokens:** Opaque UUIDs generated by the backend. Stored in `chrome.storage.local`. Used to retrieve/refresh real tokens from the backend. Client secrets never leave the backend.

## Storage

- **`chrome.storage.local`**: Google session (`googleSessionToken`, `googleAccessToken`, `googleTokenTime`), GitHub session (`githubSessionToken`, `githubUsername`), cached events (`cachedEvents`, `cacheTime`), cached PRs (`cachedPRs`, `prCacheTime`), notification tracking (`notifiedEventKeys`, `notifiedPRKeys`), PR repo filter (`enabledPRRepos`)
- **`localStorage`**: UI preferences — dark mode, mini calendar collapsed state, enabled calendar IDs, PR section collapsed state, show upcoming toggle
