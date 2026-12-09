// The Pages endpoint is retired. Never accept real URL credentials here.
// Existing immutable previews must retain GARMIN_PUSH_ENABLED unset or false.
import { json } from "../../../_lib/garmin-core.js";
export const onRequest = () => json({error:"This ingestion endpoint is retired"},410);
