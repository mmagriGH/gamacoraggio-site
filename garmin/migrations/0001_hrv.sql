-- Apply once to an existing database, only after approved migration review.
ALTER TABLE garmin_health ADD COLUMN hrv_milliseconds INTEGER CHECK (hrv_milliseconds IS NULL OR (typeof(hrv_milliseconds)='integer' AND hrv_milliseconds BETWEEN 1 AND 1000));
