-- PV Monitor schema. Works on plain PostgreSQL 14+; TimescaleDB features are enabled when the extension exists.
CREATE TABLE IF NOT EXISTS devices (
  id text PRIMARY KEY, site_id text NOT NULL, name text, fw text,
  online boolean NOT NULL DEFAULT false, last_seen timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS telemetry (
  device_id text NOT NULL, ts timestamptz NOT NULL,
  v double precision NOT NULL, i double precision NOT NULL, g double precision NOT NULL, t double precision NOT NULL,
  p double precision NOT NULL, pressure double precision,
  efficiency double precision, pr double precision, p_tcorr double precision,
  PRIMARY KEY (device_id, ts)                      -- idempotent inserts: device + ts unique
);

CREATE TABLE IF NOT EXISTS predictions (
  device_id text NOT NULL, ts timestamptz NOT NULL,
  class text, confidence double precision, p_pred double precision,
  residual double precision, residual_rel double precision, model_version text,
  status text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','unavailable')),
  PRIMARY KEY (device_id, ts)
);

CREATE TABLE IF NOT EXISTS forecasts (
  device_id text NOT NULL, made_at timestamptz NOT NULL, target_ts timestamptz NOT NULL,
  p_forecast double precision NOT NULL, p_low double precision, p_high double precision, model_version text,
  PRIMARY KEY (device_id, target_ts, made_at)
);

CREATE TABLE IF NOT EXISTS alerts (
  id bigserial PRIMARY KEY, device_id text, type text NOT NULL, severity text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','ack','resolved')),
  message text NOT NULL, opened_at timestamptz NOT NULL DEFAULT now(),
  ack_at timestamptz, ack_by text, resolved_at timestamptz, resolved_by text, last_notified_at timestamptz
);
CREATE INDEX IF NOT EXISTS alerts_status_idx ON alerts (status, opened_at DESC);
CREATE INDEX IF NOT EXISTS alerts_device_idx ON alerts (device_id, opened_at DESC);

CREATE TABLE IF NOT EXISTS reports (
  id bigserial PRIMARY KEY, device_id text NOT NULL, kind text NOT NULL, lang text NOT NULL DEFAULT 'fr',
  period_from timestamptz NOT NULL, period_to timestamptz NOT NULL,
  path text NOT NULL, size_bytes integer, created_at timestamptz NOT NULL DEFAULT now(), created_by text NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id bigserial PRIMARY KEY, email text UNIQUE NOT NULL, password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','viewer')), token_version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rejected_messages (
  id bigserial PRIMARY KEY, ts timestamptz NOT NULL DEFAULT now(), topic text NOT NULL, reason text NOT NULL, payload text
);
CREATE INDEX IF NOT EXISTS rejected_ts_idx ON rejected_messages (ts DESC);

CREATE TABLE IF NOT EXISTS settings (
  key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), updated_by text
);

-- Append-only audit trail with a hash chain for tamper evidence.
CREATE TABLE IF NOT EXISTS audit_logs (
  id bigserial PRIMARY KEY, ts timestamptz NOT NULL,
  level text NOT NULL, category text NOT NULL, event_code text NOT NULL, phase text NOT NULL DEFAULT 'single',
  message text NOT NULL, device_id text, site_id text, actor text NOT NULL DEFAULT 'system',
  correlation_id text, context jsonb NOT NULL DEFAULT '{}'::jsonb, alert_id bigint, resolved_at timestamptz,
  prev_hash text, hash text NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_ts_idx ON audit_logs (ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS audit_cat_idx ON audit_logs (category, level, ts DESC);
CREATE INDEX IF NOT EXISTS audit_device_idx ON audit_logs (device_id, ts DESC);
CREATE INDEX IF NOT EXISTS audit_corr_idx ON audit_logs (correlation_id);
CREATE INDEX IF NOT EXISTS audit_alert_idx ON audit_logs (alert_id);

CREATE OR REPLACE FUNCTION audit_logs_append_only() RETURNS trigger AS $$
BEGIN
  -- Only the retention job may delete, and it must opt in explicitly inside its transaction.
  IF TG_OP = 'DELETE' AND current_setting('pv.allow_retention', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'audit_logs is append-only (% rejected)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_logs_no_update ON audit_logs;
CREATE TRIGGER audit_logs_no_update BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_append_only();
DROP TRIGGER IF EXISTS audit_logs_no_truncate ON audit_logs;
CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_append_only();

-- TimescaleDB (hypertable, retention, continuous aggregates) is applied by src/db.ts:applyTimescale(),
-- outside any transaction: TimescaleDB refuses to create continuous aggregates inside one.
