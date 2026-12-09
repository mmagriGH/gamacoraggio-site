# Isolated cloud transport acceptance

Do not use the connected-account preview Worker, its database, queues, OAuth
credentials or encryption key for this test. Do not register any provider
endpoint. All input must be fictional. The deployed preview remains disabled.

## Provisioning

Create a separate disposable D1 database and two queues, with names beginning
endurostrength-fixture-. Set both queues to 86400-second retention, zero delivery
delay. Use a separate Worker named endurostrength-fixture-ingestion. The fixture
configuration must bind only the new resources. Apply garmin/schema.sql only
to the disposable database. No Pages service binding is needed.

Use transport.mjs unchanged, with bearer authentication for this isolated
synthetic exercise only. The fixture environment has no provider credentials,
no real permissions, no real user records and no provider registration.
Use independent random 32-byte base64url secrets for GARMIN_INGESTION_TOKEN
and GARMIN_QUEUE_KEY_B64. Never print them or commit them. Fixture-only gate
values exercise the ready branch; they do not represent actual provider,
security or compliance approvals.

## Acceptance criteria

1. Reject missing or invalid bearer authentication.
2. Seed only a fictional connection with FIXTURE_ACTIVITY and FIXTURE_HEALTH,
   with updated_at earlier than the first receipt.
3. Send fictional activity and wellness summaries with a valid fixture bearer.
   Require HTTP 200, then independently verify expected D1 rows.
4. Replay identical payloads; require one row per logical identity.
5. Send an updated activity after a new receipt second; verify updated metrics.
6. Send a synthetic permission change with granular consent disabled; verify
   both categories removed and permissions cleared.
7. Send another activity; verify no record is restored.
8. Send a synthetic deregistration; verify connection removed.
9. Send an unsupported group inside a syntactically valid envelope; verify
   encrypted message reaches the isolated dead-letter queue after retries.
   Do not expose or decrypt dead-letter contents in logs.
10. Confirm connected-account preview healthcheck still reports disabled.

Use bounded polling for eventual queue delivery. HTTP 200 alone is not evidence
of D1 processing. Record only aggregate fixture results and status codes.
Do not redrive the failed message. Delete the disposable Worker, both fixture
queues and fixture database after acceptance, verifying resource names first.
Do not delete or modify endurostrength-preview-* resources.

This exercise does not establish real provider authentication, permission
semantics, compliance, or readiness for actual athlete data.
