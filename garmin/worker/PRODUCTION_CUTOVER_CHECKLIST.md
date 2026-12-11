# Garmin production cutover — EnduroStrength 2.0

Status: source preparation only, not approval or deployment. Existing preview and production website remain unchanged.

## A. Provider evidence — owner must verify
- [ ] Garmin app access tier and public production eligibility for GamaCoraggio LLC (not merely successful OAuth or Starter access).
- [ ] Approved Activity and Health API scopes, daily/sleep/HRV payload contract, permission/deregistration subscriptions, registered callback and delivery domains.
- [ ] Verify actual provider-supported Push authentication, not Ping-only headers. Network-only preview is not production authentication.
- [ ] Confirm production credential replacement/rotation; do not copy credentials, account digests or payloads into issues, chat or source.
- [ ] Confirm permitted display, deterministic adaptive use, paid feature use and separate AI inference/processor authorization; no model training, evaluation or development with Garmin data.
- [ ] Confirm applicable agreement, privacy notice, attribution and explicit consent.

## B. Separate production infrastructure — prepare disabled
- [ ] Choose reviewed Cloudflare data location and processor terms; create dedicated production D1, queue and DLQ with independent encryption keys and actual retention/recovery settings.
- [ ] Apply garmin/schema.sql to the new empty D1 only; verify schema and resource identities.
- [ ] Use ignored local copy of wrangler.production.example.jsonc; dry run. Keep push/review flags false, no public route, workers.dev and preview URLs disabled.
- [ ] Production Pages bindings GARMIN_DB and GARMIN_INGESTION must refer only to production resources. Preserve existing site settings; do not replace root Pages config.
- [ ] Verify OAuth callback https://gamacoraggio.com/endurostrength/oauth/garmin/callback against registered URI; no forwarding codes or copying preview credentials.
- [ ] Verify logs, WAF, alternate ingress, account boundaries, replay handling, consent deletion and retention. Validate provider retry and dead-letter handling; never blindly replay.
- [ ] Review large daily payload compatibility independently; only then consider GARMIN_PRODUCTION_DAILY_PAYLOAD_REVIEWED. Review HRV mapping independently.
- [ ] Replace development privacy wording with accurate release disclosures after approved processing/retention details are confirmed, before live release.

## C. Evidence before cutover
- [ ] Run npm test on exact backend SHA; all tests passing.
- [ ] Complete Xcode hardening/upgrade gates and physical iPhone/Watch build and regression on exact app SHA.
- [ ] Authorized preview: OAuth renewal, all four ingestion categories, HRV display, history deduplication and removal/restoration, foreground sync and consent withdrawal.
- [ ] Test production using approved credentials and an internal consenting tester; verify data appears only in production database, no cross-environment access.
- [ ] Verify app feature gates are off by default; individually review production activity/wellness, HRV, planning, AI and processor permissions. Never enable all flags as a group.
- [ ] Test expired access/valid refresh, explicit withdrawal, service failure and restart.
- [ ] Confirm retention and actual D1/queue/DLQ recovery settings; verify account disconnect/deletion.
- [ ] Establish rollback: stop new production imports without deleting user data or disabling withdrawal. Keep preview separate and disabled after cutover. No automatic fallback from production to preview.

## D. Pilot-to-production continuity
The preview database and production database deliberately do not share credentials, encrypted records or OAuth state. Plan for one explicit production authorization for the tester, especially if Garmin changes client credentials. Do not silently transfer preview tokens or widen the pilot. Subsequent ordinary upgrades must preserve the production installation identity and connection. Apple Health remains an accurately labeled fallback. Do not promise historical backfill beyond the approved tier.

## E. Launch phases
1. Approved production OAuth + activities and history.
2. Reviewed daily wellness, sleep and HRV display.
3. Separately permitted deterministic Adaptive Training.
4. Separately permitted AI inference, consent, disclosures and processor controls; otherwise keep Garmin data excluded from AI.
5. Public rollout only after owner records all release evidence and rollback readiness.

Use PRODUCTION_PREPARATION.md for exact review flags and resource separation. This checklist is not authorization to enable any flag or deploy public ingestion.


## F. Owner-run provisioning (Dec 10)
Use the existing branch. From the repository root, run node garmin/worker/provision-production.mjs --account YOUR_ACCOUNT_ID for a read-only inventory. Confirm no production Worker, D1 or queues of the above names exist. The apply form adds --apply --confirm-new-worker --location enam (example US East location hint; choose only after reviewing residency needs). The script reruns npm test before making any changes. This provisions a new D1, applies base schema and HRV migration, creates both queues with 24-hour message retention, builds and deploys a disabled Worker with no public routes. It does not reuse existing resources. If a command fails, stop; partial resources remain and need manual review. Do not rerun blindly. The config is private and ignored. No credentials, bindings in Pages, DNS, Garmin callback or preview settings are altered.

Production verification is now independent of preview. Configure GARMIN_PRODUCTION_ACCESS_MODE=verification and GARMIN_VERIFICATION_ACCOUNT_SHA256S as one or two distinct SHA-256 digests (secret, local generation, no raw IDs in support logs) on both Pages and Worker only after ingress and OAuth are approved. No daily expiration applies to this permanent verification environment. Unknown accounts are rejected before the queue; both OAuth and delivery enforce the same admission policy. Do not use the preview network-only authentication mode in production. Garmin-informed planning/AI remains off during verification. Single-account verification is internal acceptance only; complete two distinct consenting users and provider Partner Verification before general availability. After passing verification and all launch reviews, configure GARMIN_PRODUCTION_ACCESS_MODE=starter, GARMIN_STARTER_LAUNCH_REVIEWED=true and GARMIN_STARTER_USER_LIMIT to the confirmed account-specific capacity, identically in both environments. Do not guess the limit. Admission counts unique linked Garmin accounts atomically at OAuth completion, not installations; this is a local concurrent connection cap, not a substitute for Garmin's own quota.

No production flags are enabled by the provisioning script. Review actual queue/DLQ retention and D1 recovery, production Push authentication, credential rotation, permissions and privacy separately. Keep the existing custom domain on preview until the authorized cutover. Never put secrets in a Git-tracked file or share the local config after adding secrets.

## Recovery and cutover evidence, December 10
Owner-provided terminal and dashboard evidence: production Worker and D1 (ENAM), two production queues (86400s each), independent Worker/Pages secrets, Pages production D1/service bindings, production callback configured but not registered, Free plan (7-day Time Travel), Time Travel bookmark available, backend fb1ca44 regression 91/91, app 8588141 simulator regression 955 passed/1 skipped and synthetic legacy migration passed. These are historical baseline results, not validation of subsequent commits. Production remains disabled. Record synthetic recovery exercise, deletion reconciliation, signed-off recovery policy and privacy notice before enabling GARMIN_RECOVERY_REVIEWED in both environments. Provider authentication, permitted use, actual capacity and live physical verification remain unconfirmed.

## G. Single-client environment switch
The existing Starter credential reuse is a working assumption, not provider confirmation. Do not change the single registered callback or transfer the hostname while ingress authentication is unconfirmed. After approval, deploy the reviewed Pages code disabled; validate production bindings and readiness without health data. Plan downtime explicitly. Resolve preview withdrawal and remove preview authorization flows/records under the reviewed deletion policy **before** reauthorizing the same Garmin account in production: revoking the shared client grant after production authorization could revoke the new link as well. Pause preview ingestion and account linking, check both queues, do not copy or replay messages across environments. Use Garmin Connected Apps for unresolved upstream revocation. Coordinate registered callback and hostname changes, verify production-only resources, then use a reviewed Release build for one or two consenting accounts (two required before general availability). Do not re-enable preview ingestion for the same client without reviewing routing and consent implications. On rollback stop production access and retain withdrawal; do not silently reconnect to preview. Confirm Garmin provider ordering/retry semantics and do not blindly accept late preview notifications.
