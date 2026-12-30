-- Revert Migration 062
DELETE FROM ws_connection_tickets WHERE principal_type = 'GATEWAY';

ALTER TABLE ws_connection_tickets
  DROP CONSTRAINT IF EXISTS ws_connection_tickets_principal_type_check;

ALTER TABLE ws_connection_tickets
  ADD CONSTRAINT ws_connection_tickets_principal_type_check
  CHECK (principal_type IN ('STAFF', 'AGENT', 'CUSTOMER'));
