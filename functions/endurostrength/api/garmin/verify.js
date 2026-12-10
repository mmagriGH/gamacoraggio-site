import { verifyAuthorization } from "../../../_lib/garmin-handlers.js";
export const onRequestPost = verifyAuthorization;
