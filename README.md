# WhatsApp CRM

## Overview

WhatsApp CRM is a compact team inbox for the Meta WhatsApp Cloud API. It combines an Express backend, PostgreSQL persistence, and a browser-based conversation workspace for receiving, sending, and tracking customer messages.

Version 1.1.0 focuses on reliable webhook processing, idempotent outbound delivery, authenticated media access, and safer administration.

## Features

- Signed, retry-safe Meta webhook processing for batched messages and statuses.
- Idempotent outbound sending with durable `pending`, `sending`, `sent`, `failed`, and `unknown` states.
- Ordered delivery tracking for `sent`, `delivered`, `read`, `failed`, and `deleted` updates.
- Authenticated media streaming with ownership, MIME type, filename, and size validation.
- Safe conversation rendering, stable polling, scroll preservation, and session-expiry recovery.
- Role-based authentication, login throttling, audit logs, and deployment-only admin creation.
- Checksum-tracked PostgreSQL migrations and automated API, integration, security, and browser tests.

## Installation

Requirements: Node.js 22, PostgreSQL, and a Meta app configured for the WhatsApp Cloud API.

```sh
git clone https://github.com/shore360-admin/whatsapp-crm.git
cd whatsapp-crm
npm ci
cp .env.example .env
```

Replace every placeholder in `.env`. Keep secrets out of source control and set `META_GRAPH_API_VERSION=v25.0`.

## Getting started

Apply the database migrations, create the first administrator, validate the Meta credentials, and start the application:

```sh
npm run migrate
npm run create-admin
npm run meta:smoke
npm start
```

Set `ADMIN_NAME`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD` in the environment before running `create-admin`; never pass the password as a command-line argument. Configure Meta's callback URL as your public HTTPS origin followed by `/webhook`, using the same `VERIFY_TOKEN` configured in the application.

Run the verification suites with:

```sh
npm test
npm run test:browser
```

## Documentation

- [v1.0.0 to v1.1.0 changelog](CHANGELOG.md)
- [v1.1.0 reliability and security plan](docs/release-v1.1.0-plan.md)
- [v1.1.0 staging rollout checklist](docs/release-v1.1.0-rollout.md)
- [Environment configuration template](.env.example)

The authenticated API exposes outbound sending at `POST /api/messages/send`, outbound state lookup at `GET /api/messages/outbound/:idempotencyKey`, and retained media access at `GET /api/messages/:messageId/media`.
