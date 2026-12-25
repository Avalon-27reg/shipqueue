ALTER TABLE external_gates ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE external_gates ADD COLUMN IF NOT EXISTS default_decision TEXT;
ALTER TABLE external_gates ADD COLUMN IF NOT EXISTS options_json JSONB NOT NULL DEFAULT '[]'::jsonb;
