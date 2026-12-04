-- Database-level guards for the double-entry ledger.
-- The application already refuses unbalanced journals (ledger.util.ts); these triggers make the
-- invariant hold even for writes that bypass the application (psql, scripts, future bugs).

-- 1. Every journal must sum to exactly zero. A DEFERRED constraint trigger runs at COMMIT, after
--    all legs of a journal have been inserted, so multi-row journals are checked as a whole.
CREATE OR REPLACE FUNCTION ledger_assert_journal_balanced() RETURNS trigger AS $$
DECLARE
  journal_sum NUMERIC;
BEGIN
  SELECT COALESCE(SUM(amount_thb), 0) INTO journal_sum
  FROM ledger_entries
  WHERE journal_id = NEW.journal_id;

  IF journal_sum <> 0 THEN
    RAISE EXCEPTION 'Unbalanced ledger journal % (sum = %)', NEW.journal_id, journal_sum
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ledger_journal_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_assert_journal_balanced();

-- 2. Posted entries are immutable: corrections are new compensating journals, never edits.
--    (Deleting is still allowed — the paper-account reset wipes the ledger on purpose.)
CREATE OR REPLACE FUNCTION ledger_forbid_update() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries are append-only (attempted UPDATE on %)', OLD.id
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_entries_append_only
  BEFORE UPDATE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_update();
