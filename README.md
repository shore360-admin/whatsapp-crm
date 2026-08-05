# WhatsApp CRM

WhatsApp CRM v1.1.0 is a small Express/PostgreSQL inbox for the Meta WhatsApp Cloud API. This release requires signed webhooks, idempotent outbound requests, authenticated media access, and versioned database migrations.

## Configure and start

Copy `.env.example` into your deployment secret store and replace every required value. Startup deliberately fails when a required database, JWT, proxy, or Meta value is missing. Keep the existing production `JWT_SECRET` during upgrade so active sessions remain valid.

```sh
npm ci
npm run migrate
npm start
```

The frontend and backend must be deployed together because every outbound request now supplies a UUID in `Idempotency-Key`. Configure the load balancer topology accurately with `TRUST_PROXY_HOPS`; the in-process login limiter assumes exactly one backend process.

## Bootstrap the first administrator

Set `ADMIN_NAME`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD` in the container's secret-backed environment, then execute the CLI in the already configured service:

```sh
docker compose exec app npm run create-admin
```

Never put the password in a command-line argument. The CLI checks password strength, serializes competing attempts with a PostgreSQL advisory lock, refuses to run when an administrator exists, and writes an audit record. There is no HTTP bootstrap endpoint.

## Meta setup and smoke test

Set `META_GRAPH_API_VERSION=v25.0`, `META_APP_SECRET`, `PHONE_NUMBER_ID`, `WHATSAPP_TOKEN`, and `VERIFY_TOKEN`. Send and media URLs are generated from the same Graph version. Before staging rollout, verify the token and phone-number ownership without printing the token:

```sh
docker compose exec app npm run meta:smoke
```

Meta webhook POSTs must include a valid `X-Hub-Signature-256`; callback GET verification continues to use `VERIFY_TOKEN`. Meta-hosted media is proxied only while Meta retains it and is never durably copied by this release.

## API behavior

- `POST /api/messages/send` requires a UUID `Idempotency-Key` and returns `200` when sent, `202` while pending/sending/unknown, or `502` after a definitive Meta rejection.
- `GET /api/messages/outbound/:idempotencyKey` returns the persisted state without retrying the send.
- `GET /api/messages/:messageId/media` streams retained inbound media through an authenticated, no-store proxy.

An `unknown` send must not be retried automatically. A human may make a deliberate second send with a new idempotency key only after accepting the duplicate-delivery risk.

## Tests

```sh
npm test
npm run test:browser
```

CI runs migrations twice against PostgreSQL, then runs the API/unit and Playwright suites. The full design and rollout checklist is in [`docs/release-v1.1.0-plan.md`](docs/release-v1.1.0-plan.md).
