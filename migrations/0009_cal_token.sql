-- trip-app v0.15 2026-12-15: unguessable token for the read-only calendar (ICS) feed of a trip
ALTER TABLE trips ADD COLUMN cal_token TEXT;
