CREATE TABLE IF NOT EXISTS es_strava_attempts(state TEXT PRIMARY KEY, seat TEXT, challenge TEXT, expires INTEGER, proof TEXT);
CREATE TABLE IF NOT EXISTS es_strava_seats(seat TEXT PRIMARY KEY, athlete TEXT UNIQUE);
CREATE TRIGGER IF NOT EXISTS es_strava_capacity BEFORE INSERT ON es_strava_seats WHEN (SELECT COUNT(*) FROM es_strava_seats)>=10 AND NOT EXISTS(SELECT 1 FROM es_strava_seats WHERE seat=NEW.seat)
BEGIN SELECT RAISE(ABORT,'full'); END;
