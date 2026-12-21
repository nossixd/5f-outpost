-- FR-03: extend the existing ERD report table without rewriting migration 005.
BEGIN;

CREATE SEQUENCE IF NOT EXISTS report_ticket_number_seq;

ALTER TABLE report ADD COLUMN IF NOT EXISTS ticket_number text;
ALTER TABLE report ADD COLUMN IF NOT EXISTS recipient_id int REFERENCES client(client_id) ON DELETE RESTRICT;
ALTER TABLE report ADD COLUMN IF NOT EXISTS title varchar(200);
ALTER TABLE report ADD COLUMN IF NOT EXISTS priority varchar(20);
ALTER TABLE report ADD COLUMN IF NOT EXISTS resolution_summary text;
ALTER TABLE report ADD COLUMN IF NOT EXISTS closed_by int REFERENCES "app_user"(user_id) ON DELETE SET NULL;
ALTER TABLE report ADD COLUMN IF NOT EXISTS closed_at timestamptz;

UPDATE report
SET ticket_number = 'ZG-' || LPAD(nextval('report_ticket_number_seq')::text, 3, '0')
WHERE ticket_number IS NULL;

ALTER TABLE report ALTER COLUMN ticket_number
  SET DEFAULT ('ZG-' || LPAD(nextval('report_ticket_number_seq')::text, 3, '0'));
ALTER TABLE report ALTER COLUMN ticket_number SET NOT NULL;
ALTER TABLE report ALTER COLUMN status SET DEFAULT 'new';
UPDATE report SET status = 'new' WHERE status IS NULL;
ALTER TABLE report ALTER COLUMN status SET NOT NULL;

SELECT setval(
  'report_ticket_number_seq',
  COALESCE(MAX(SUBSTRING(ticket_number FROM '^ZG-([0-9]+)$')::bigint), 1),
  MAX(SUBSTRING(ticket_number FROM '^ZG-([0-9]+)$')::bigint) IS NOT NULL
)
FROM report;

CREATE UNIQUE INDEX IF NOT EXISTS report_ticket_number_idx ON report(ticket_number);
CREATE INDEX IF NOT EXISTS report_order_created_idx
  ON report(order_id, created_at DESC, report_id DESC);

CREATE TABLE IF NOT EXISTS report_event (
  event_id bigserial PRIMARY KEY,
  report_id int NOT NULL REFERENCES report(report_id) ON DELETE CASCADE,
  event_type varchar(30) NOT NULL
    CHECK (event_type IN ('created', 'status_changed', 'note_added', 'closed')),
  old_status varchar(30),
  new_status varchar(30),
  body text,
  actor_user_id int REFERENCES "app_user"(user_id) ON DELETE SET NULL,
  actor_name varchar(256) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS report_event_history_idx
  ON report_event(report_id, created_at, event_id);

COMMIT;
