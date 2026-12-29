-- Move databases created with the old 120 W demo default to this 3.5 W panel.
-- A user-adjusted threshold is preserved unless it still has the old default.
UPDATE settings
SET value = jsonb_set(value, '{p_nominal_w}', '3.5'::jsonb),
    updated_at = now(),
    updated_by = 'system'
WHERE key = 'thresholds'
  AND value->>'p_nominal_w' = '120';
