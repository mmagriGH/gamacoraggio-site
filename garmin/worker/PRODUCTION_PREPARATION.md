# Production preparation — disabled, no public endpoint

The production example is a planning artifact, not authorization to deploy or receive real data. Keep the working preview configuration intact. Do not overwrite the Pages dashboard configuration or move the existing custom domain.

## Preparation

After choosing an approved data location, create a new production D1 database and separate delivery and dead-letter queues. Apply schema.sql only to the newly created empty database. Record retention settings and verify the database and queue identities before any deploy. Use independent encryption keys stored as secrets. Keep the production config local and untracked; do not reuse preview resources or credentials.

Copy wrangler.production.example.jsonc to an ignored local file, replace the placeholder database ID, and dry-run. All review flags and push must remain false, auth mode unconfirmed, workers_dev and preview_urls false, and no public route. Do not deploy until the resource and processor review is complete.

## Activation sequence

1. Verify an authorized authentication-only diagnostic trial, including platform metadata and alternate ingress paths. Do not collect bodies or raw invocation logs. A client identifier alone is not authentication. No real trial until processor and ingress authorization are established.
2. Review event identity, ordering, consent/relink races, retention and downstream use. Synthetic receipt fencing does not establish provider event ordering.
3. Conduct an approved controlled preview test using only the supported subscriptions. Register endpoints only at this step, with explicit approval. Disable unsupported subscriptions.
4. Validate display, planning and AI independently. Do not activate all gates together.
5. Verify production-only Pages bindings, OAuth callback and privacy disclosures; plan the single registered callback cutover and rollback. Transfer the dedicated public hostname only after controlled preview acceptance and production readiness. Never bind production to preview storage.
6. Validate Release build, migration, physical devices and rollback before public rollout.

No live endpoint registration, real data processing, production merge, key transfer or public routing is authorized by this document.
