-- Apply once, only after the scope/retention review.
-- Never run automatically; both gates must remain off until migration is verified.
ALTER TABLE garmin_activities ADD COLUMN performance_json TEXT;
