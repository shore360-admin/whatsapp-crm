# WhatsApp CRM v1.1.0 Reliability and Security Release

## Summary

Implement all P1/P2 review findings in a dedicated `agent/release-v1.1.0` worktree. The second pass tightens four areas from the original plan:

- webhook retries must be idempotent after partial batch success;
- outbound sends must never hold a database transaction across the Meta request;
- delivery statuses must reject stale, out-of-order updates;
- media proxying must enforce Meta's ownership, authorization, expiry, and size rules.

## Interfaces and schema

- Add required configuration: `META_GRAPH_API_VERSION=v25.0`, `META_APP_SECRET`, and `TRUST_PROXY_HOPS=1`.
- Update `.env.example` and fail startup when required configuration is absent.
- Require `Idempotency-Key: <UUID>` on `POST /api/messages/send`.
  - `200`: sent or previously sent with that key.
  - `202`: pending, sending, or delivery outcome unknown.
  - `502`: Meta definitively rejected the send; persisted state is `failed`.
- Add authenticated endpoints:
  - `GET /api/messages/outbound/:idempotencyKey`
  - `GET /api/messages/:messageId/media`
- Remove `POST /api/setup-admin`; replace it with `npm run create-admin`.
- Add migrations and `npm run migrate`.
- Extend `messages` with `client_request_id UUID`, `send_status TEXT`, `delivery_status TEXT`, `delivery_status_at TIMESTAMPTZ`, `message_type TEXT`, media metadata fields, `meta_error JSONB`, and `updated_at TIMESTAMPTZ`.
- Add partial unique indexes for non-null `meta_message_id` and `client_request_id`, plus uniqueness for normalized customer phone numbers and user emails.

## P1 implementation

1. **Supported Meta API**
   - Replace hard-coded `v18.0` with validated `META_GRAPH_API_VERSION`.
   - Set staging to `v25.0` and smoke-test its token and phone-number ID before rollout.
   - Centralize Graph URLs so send and media requests always use the same configured version.
2. **Webhook authentication**
   - Capture exact raw JSON bytes through the Express JSON parser's `verify` hook.
   - Validate `X-Hub-Signature-256` using HMAC-SHA256 and `crypto.timingSafeEqual`.
   - Reject absent, malformed, or incorrect signatures with `401` before database access.
   - Keep GET callback verification separate and compare `hub.verify_token` with `VERIFY_TOKEN`.
3. **Complete, retry-safe webhook processing**
   - Iterate every `entry`, `change`, inbound `message`, and `status`.
   - Process each message in its own transaction.
   - Upsert the customer, insert by unique Meta message ID, and treat conflicts as successful duplicates.
   - Return `500` when a later event fails so a retry makes already committed events no-ops.
   - Return `200` only when every event was stored, updated, or identified as a duplicate.
   - Log event IDs and failure categories without tokens or customer message bodies.
4. **Status ordering**
   - Process `sent`, `delivered`, `read`, `failed`, and `deleted` statuses.
   - Update only for a newer timestamp; at equal timestamps use deterministic progression rank and never regress a successful progression.
   - Store failure details in `meta_error`.
5. **Outbound idempotency**
   - Commit a `pending` message before contacting Meta, then atomically claim `pending -> sending`.
   - Never hold a database transaction during the Meta request.
   - Concurrent or repeated keys return existing state without another Meta request.
   - Persist definite rejection as `failed`; retry accepted-result persistence with bounded backoff.
   - Return `202` for uncertain persistence and never resend automatically.
   - On startup mark stale `sending` rows as `unknown`; retries require a new key and explicit duplicate-risk confirmation.
6. **Stored-XSS removal**
   - Eliminate API-derived `innerHTML`; use DOM construction and `textContent` for all API-derived values.
   - Cover scripts, event attributes, malformed tags, and HTML entities.
7. **Wrong-recipient race prevention**
   - Abort stale history requests and use monotonically increasing request IDs.
   - Capture customer ID and phone at send start, disable sending during the request, and refresh only that conversation.
8. **Admin bootstrap**
   - Remove the public route.
   - Implement `npm run create-admin` using `ADMIN_NAME`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD`.
   - Use a transaction and PostgreSQL advisory lock, reject an existing admin, validate password strength, insert atomically, and audit.

## P2 implementation

1. **Media preservation and access**
   - Persist metadata for supported media messages.
   - Proxy `GET /{media-id}?phone_number_id={PHONE_NUMBER_ID}`, then fetch the five-minute URL with the Meta bearer token.
   - Stream without returning or logging temporary URLs/tokens.
   - Enforce image 5 MB, audio/video 16 MB, document 100 MB, and sticker 100 KB limits; validate MIME and sanitize filenames.
   - Return `Cache-Control: no-store` and clear `404/410` expiry responses.
   - Download in the UI through authenticated fetch and revoke its temporary object URL.
2. **Stable polling and scrolling**
   - Reconcile bubbles by message ID, preserve the scroll anchor, and only auto-scroll when appropriate.
   - Prevent overlapping polls and keep exactly one interval, cleared on logout or session expiry.
3. **Expired-session recovery**
   - Centralize authenticated browser fetches; on `401/403`, clear auth, stop polling, abort requests, reset chat state, show login, and report expiry.
4. **Login protection**
   - Trust the configured proxy hop count.
   - Limit failed login attempts to 10 per IP per 15 minutes and 25 per normalized-email hash per hour.
   - Reset keys after success and use identical `401 Invalid email or password` responses plus generic `429` throttling.

## Migrations, tests, and rollout

1. Add a checksum-tracked `schema_migrations` table and advisory-locked migration runner.
2. Supply a baseline migration for new installations and additive upgrade migrations for staging.
3. Before uniqueness, merge duplicate phone customers into the lowest ID, reassign messages, preserve the first non-placeholder name, retain the earliest duplicate Meta message, log counts, and abort on unresolved references.
4. Add Node/Supertest coverage for signatures, batches, partial failures/retries, status ordering, outbound concurrency/uncertainty, media authorization, bootstrap locking, and login limits.
5. Add Playwright coverage for stored XSS, rapid chat switching, wrong-recipient prevention, scroll preservation, login/logout, expired sessions, media, and send states.
6. Add GitHub Actions with PostgreSQL and require migration, API, and browser suites.
7. Roll out by backing up staging, preserving `JWT_SECRET`, configuring Meta/proxy settings, migrating, deploying backend and UI together, smoke-testing signed events and all data paths, and monitoring webhook/auth/send/media failure categories.

## Worktree and assumptions

- Branch: `agent/release-v1.1.0`, based on current `main`.
- Worktree: `/home/arx/github-whatsapp-crm/.worktrees/release-v1.1.0`.
- `.worktrees/` is repository-locally excluded in `.git/info/exclude`.
- Use versioned SQL migrations, a deployment-only admin CLI, an authenticated Meta media proxy, and single-process rate limiting.
- Media remains available only while Meta retains it; durable object storage is outside v1.1.0.
- Frontend and backend deploy together, so idempotency keys require no compatibility period.

References: [Meta status notifications](https://www.postman.com/meta/whatsapp-business-platform/request/rgtfq23/message-status-update-notifications), [Meta media retrieval](https://www.postman.com/meta/whatsapp-business-platform/request/fpj02x0/retrieve-media-url), and [Meta media limits](https://www.postman.com/meta/whatsapp-business-platform/folder/13382743-ecb27be5-4d27-4763-bbee-6a8002c04bf3).
