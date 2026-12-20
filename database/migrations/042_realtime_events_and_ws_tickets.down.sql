-- Migration 042 Down: Remove durable real-time event log and WS ticket table

BEGIN;

DROP TABLE IF EXISTS ws_connection_tickets;
DROP TABLE IF EXISTS realtime_events;

COMMIT;
