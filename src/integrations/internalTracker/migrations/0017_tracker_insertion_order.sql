-- UUIDs do not reflect the write order of two records sharing a millisecond.
-- Setting the default separately avoids rewriting history or inventing an order
-- for old rows. Reads retain their previous UUID tie-breaker for those rows.
CREATE SEQUENCE IF NOT EXISTS tracker_insertion_order_seq AS bigint;

ALTER TABLE task_events ADD COLUMN IF NOT EXISTS insertion_order bigint;
ALTER TABLE task_events ALTER COLUMN insertion_order SET DEFAULT nextval('tracker_insertion_order_seq');

ALTER TABLE quality_gate_runs ADD COLUMN IF NOT EXISTS insertion_order bigint;
ALTER TABLE quality_gate_runs ALTER COLUMN insertion_order SET DEFAULT nextval('tracker_insertion_order_seq');

ALTER TABLE merge_request_records ADD COLUMN IF NOT EXISTS insertion_order bigint;
ALTER TABLE merge_request_records ALTER COLUMN insertion_order SET DEFAULT nextval('tracker_insertion_order_seq');
