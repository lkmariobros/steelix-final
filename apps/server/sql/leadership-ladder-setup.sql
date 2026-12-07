-- Leadership ladder revamp. RUN on live DB: 3 Dec 2026 (one transaction, committed).
-- Safe to re-run. Approved by the user before running.
-- Ladder (agreed): Advisor -> Sales Leader -> Group Leader -> Supreme Leader -> Director.
-- Rates are admin-entered (Super Admin only). No defaults, no effective date, no timelock.

-- 1) Director tier on the agent_tier enum (group_leader stays: it is on the ladder)
DO $$
BEGIN
	ALTER TYPE agent_tier ADD VALUE IF NOT EXISTS 'director';
EXCEPTION
	WHEN duplicate_object THEN NULL;
END $$;

-- 2) Team Leader was set inactive by this run. SUPERSEDED 4 Dec 2026: Team Leader IS on the
--    career path (Advisor > Sales > Team > Group > Supreme; no Director). Its rate is re-activated
--    when Super Admin saves the rate card (the save sets is_active = true for each changed rank).
UPDATE tier_commission_config SET is_active = false WHERE tier = 'team_leader';

-- 3) Rates can be decimals (e.g. 2.5%). Stored as percent, not fraction.
ALTER TABLE tier_commission_config
	ALTER COLUMN leadership_bonus_rate TYPE numeric(7, 4)
	USING leadership_bonus_rate::numeric;

-- 4) Saved payout snapshot: % applied and approval date.
--    Mapping: transaction_id = case_id, upline_agent_id = person_id,
--    upline_tier = rank at case completion date, leadership_bonus_rate = % applied,
--    leadership_bonus_amount = amount, approved_at = approval time.
ALTER TABLE leadership_bonus_payments
	ALTER COLUMN leadership_bonus_rate TYPE numeric(7, 4)
	USING leadership_bonus_rate::numeric;

ALTER TABLE leadership_bonus_payments
	ADD COLUMN IF NOT EXISTS approved_at timestamptz;

-- Backfill the one approved row so it is frozen with an approval date
UPDATE leadership_bonus_payments
SET approved_at = COALESCE(updated_at, created_at)
WHERE status = 'approved' AND approved_at IS NULL;

-- 5) Agent status history (active status on the case completion date)
CREATE TABLE IF NOT EXISTS agent_status_history (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	agent_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
	previous_status text,
	new_status text NOT NULL,
	effective_date timestamptz NOT NULL DEFAULT now(),
	changed_by text REFERENCES "user"(id),
	created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_status_history_agent_date
	ON agent_status_history (agent_id, effective_date DESC);

-- Baseline: status as of migration, dated 1970 (older cases use current status, agreed)
INSERT INTO agent_status_history (agent_id, previous_status, new_status, effective_date)
SELECT u.id, NULL, u.agent_status::text, timestamptz '1970-01-01 00:00:00+00'
FROM "user" u
WHERE NOT EXISTS (SELECT 1 FROM agent_status_history h WHERE h.agent_id = u.id);

CREATE OR REPLACE FUNCTION log_agent_status_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.agent_status IS DISTINCT FROM OLD.agent_status THEN
		INSERT INTO agent_status_history (agent_id, previous_status, new_status, effective_date)
		VALUES (NEW.id, OLD.agent_status::text, NEW.agent_status::text, now());
	END IF;
	RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_agent_status_history ON "user";
CREATE TRIGGER trg_agent_status_history
	AFTER UPDATE OF agent_status ON "user"
	FOR EACH ROW EXECUTE FUNCTION log_agent_status_change();

-- 6) NOT in this file on purpose:
--    - Rates for Sales Leader / Team Leader / Group Leader / Supreme Leader: Super Admin enters them
--      in the rate card (no defaults). Published terms (4 Dec 2026): 5 / 9 / 7 / 5. Director is removed.
--    - Recalculation of the 23 pending + 1 approved rows: dry-run preview first, then Super Admin approves.
