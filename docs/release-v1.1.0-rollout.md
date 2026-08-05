# v1.1.0 staging rollout

1. Back up staging PostgreSQL and verify the backup can be listed/restored.
2. Preserve the existing `JWT_SECRET` exactly.
3. Rotate the webhook verification token that was exposed by the upstream `route.ts` debug fallback, update Meta and `VERIFY_TOKEN` together, and follow repository history-remediation policy.
4. Configure `META_APP_SECRET`, `META_GRAPH_API_VERSION=v25.0`, and `TRUST_PROXY_HOPS=1` alongside all existing required values.
5. Run `docker compose exec app npm run meta:smoke` against staging credentials.
6. Run `docker compose exec app npm run migrate`; stop if a checksum or duplicate-email check fails.
7. Deploy backend and frontend from the same v1.1.0 artifact.
8. Verify the callback GET and a correctly signed Meta test POST; confirm a bad signature returns `401`.
9. Verify a multi-message inbound payload, a retained media download, one outbound idempotency replay, and out-of-order `sent`/`delivered`/`read` notifications.
10. Monitor categorized logs and metrics for webhook `401`/`500`, stale `sending` recovery, `unknown` sends, login throttles, and media-proxy `410`/`413`/`415`/`502` responses.

Do not roll forward if migrations are incomplete, Graph v25.0 ownership validation fails, or backend/frontend versions differ.
