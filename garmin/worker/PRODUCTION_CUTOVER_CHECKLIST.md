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
