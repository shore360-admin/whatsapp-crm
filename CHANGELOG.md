# Changelog

This document records the notable changes between WhatsApp CRM v1.0.0 and v1.1.0.

## 1.1.0 - 2026-08-06

### Added

- Centralized Meta Graph API v25.0 configuration and a credential/phone-number smoke test.
- UUID-based outbound idempotency, persisted send states, state lookup, stale-send recovery, and duplicate-risk confirmation.
- Durable storage and reconciliation for delivery statuses that arrive before the outbound message ID is persisted.
- Authenticated media proxying with Meta ownership checks, streaming, expiry handling, MIME validation, size limits, and sanitized filenames.
- Versioned, checksum-tracked, advisory-locked PostgreSQL migrations for fresh installations and upgrades.
- Deployment-only `create-admin` command with password validation, locking, atomic audit logging, and existing-admin protection.
- API, PostgreSQL integration, security, and Playwright browser suites enforced by GitHub Actions.

### Changed

- Webhook POST requests now require an exact raw-body `X-Hub-Signature-256` HMAC signature.
- Webhook batches process every entry, change, message, and status in retry-safe per-event transactions.
- Delivery updates use Meta timestamps and deterministic progression rules to reject stale or regressive states.
- Outbound sends commit and atomically claim database state before contacting Meta, without holding a transaction across the network request.
- The frontend now reconciles messages incrementally, preserves scroll position, prevents overlapping polls, and aborts stale conversation requests.
- Authentication now trusts a configured proxy-hop count and limits failed attempts by IP and normalized-email hash.
- Required configuration is validated at startup through `.env.example` and the centralized configuration loader.

### Fixed

- Partial webhook batch retries no longer duplicate already committed inbound messages.
- Crash-left `pending` sends can be safely reclaimed with the same idempotency key.
- Accepted sends preserve a known Meta message ID when final delivery-state persistence is uncertain.
- Out-of-order status notifications no longer regress successful delivery progress.
- Rapid chat switching and concurrent sends no longer render the wrong conversation or target the wrong recipient.
- Polling no longer clears and rebuilds the message feed or unexpectedly resets a user's scroll anchor.
- Expired sessions now stop polling, abort active requests, clear local authentication, and restore the login screen.

### Security

- Removed the public `POST /api/setup-admin` bootstrap endpoint.
- Removed API-derived `innerHTML` rendering to prevent stored cross-site scripting.
- Media temporary URLs and bearer tokens are never returned to the browser or written to logs.
- Unknown users and incorrect passwords now receive identical authentication failures.
- Registration and admin creation enforce bounded bcrypt passwords and transactional audit writes.
- The in-process login limiter now bounds and expires attacker-controlled keys.

### Breaking changes

- `META_GRAPH_API_VERSION=v25.0`, `META_APP_SECRET`, and `TRUST_PROXY_HOPS` are now required.
- `POST /api/messages/send` now requires `Idempotency-Key: <UUID>`.
- The first administrator must be created with `npm run create-admin`; HTTP bootstrap is no longer available.
- Database migrations must run before deploying the v1.1.0 backend and frontend together.

## 1.0.0 - 2026-07-16

- Initial WhatsApp CRM release with user authentication, customer management, conversation history, inbound webhook handling, and outbound text messaging.
