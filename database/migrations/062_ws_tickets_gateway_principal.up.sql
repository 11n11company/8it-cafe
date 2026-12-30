-- Migration 062: Allow GATEWAY principal_type in ws_connection_tickets for WebSocket-first command wakeup
ALTER TABLE ws_connection_tickets
  DROP CONSTRAINT IF EXISTS ws_connection_tickets_principal_type_check;

ALTER TABLE ws_connection_tickets
  ADD CONSTRAINT ws_connection_tickets_principal_type_check
  CHECK (principal_type IN ('STAFF', 'AGENT', 'CUSTOMER', 'GATEWAY'));
