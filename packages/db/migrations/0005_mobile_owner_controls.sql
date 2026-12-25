-- Mobile owner controls: textual owner resolution note on external_gates

ALTER TABLE external_gates
  ADD COLUMN IF NOT EXISTS resolution_note TEXT;
