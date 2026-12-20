-- Additive to the existing common GARMIN_DB, never a new database.
CREATE TABLE IF NOT EXISTS es_strava_exports41(
 seat TEXT NOT NULL, workout_hash TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','created','duplicate')),
 created_at INTEGER NOT NULL,
 PRIMARY KEY(seat,workout_hash)
);
