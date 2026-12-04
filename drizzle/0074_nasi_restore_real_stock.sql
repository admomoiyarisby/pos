-- Restore Nasi Putih as a real stocked item.
--
-- 0073 treated Nasi as virtual and zeroed every branch's inventory. That was
-- wrong for the live dataset: production data shows Yield Tracking produces
-- Nasi from Beras/Beras Ketan/Air/Cuka Nasi, and POS recipes consume Nasi.
-- The `is_nasi` conversion path was never active here (`is_nasi` was false).
--
-- This migration disables the virtual flag and reverses the 0073 balance
-- cleanup exactly: 0073 wrote OUT for a positive pre-migration balance and IN
-- for a negative one, so add the signed quantity back and write a paired
-- ADJ-NASI-RESTORE row for the audit trail.
UPDATE "ingredients"
SET "is_nasi" = false
WHERE ("code" = 'ING-NASI' OR "name" = 'Nasi Putih')
  AND "is_nasi" = true;

DO $$
DECLARE
  r RECORD;
  ref TEXT := 'ADJ-NASI-RESTORE-' || to_char(now() AT TIME ZONE 'Asia/Jakarta', 'YYYYMMDDHH24MISS');
  restore_qty DOUBLE PRECISION;
  new_qty DOUBLE PRECISION;
BEGIN
  FOR r IN
    SELECT sl."branch_id", sl."ingredient_id", sl."type", sl."quantity"
    FROM "stock_ledger" sl
    JOIN "ingredients" ing ON ing."id" = sl."ingredient_id"
    WHERE (ing."code" = 'ING-NASI' OR ing."name" = 'Nasi Putih')
      AND sl."reference" LIKE 'ADJ-NASI-VIRTUAL-%'
      -- Idempotency: never restore the same branch/ingredient twice.
      AND NOT EXISTS (
        SELECT 1
        FROM "stock_ledger" restored
        WHERE restored."reference" LIKE 'ADJ-NASI-RESTORE-%'
          AND restored."branch_id" = sl."branch_id"
          AND restored."ingredient_id" = sl."ingredient_id"
      )
  LOOP
    restore_qty := CASE WHEN r."type" = 'OUT' THEN r."quantity" ELSE -r."quantity" END;

    UPDATE "inventory"
    SET "quantity" = "quantity" + restore_qty, "last_updated" = now()
    WHERE "branch_id" = r."branch_id" AND "ingredient_id" = r."ingredient_id"
    RETURNING "quantity" INTO new_qty;

    IF NOT FOUND THEN
      INSERT INTO "inventory" ("branch_id", "ingredient_id", "quantity")
      VALUES (r."branch_id", r."ingredient_id", restore_qty)
      RETURNING "quantity" INTO new_qty;
    END IF;

    INSERT INTO "stock_ledger"
      ("branch_id", "ingredient_id", "type", "quantity", "balance", "reference", "notes")
    VALUES (
      r."branch_id",
      r."ingredient_id",
      CASE WHEN restore_qty >= 0 THEN 'IN'::stock_ledger_type ELSE 'OUT'::stock_ledger_type END,
      ABS(restore_qty),
      new_qty,
      ref,
      'Restore Nasi real stock after virtual-model rollback'
    );
  END LOOP;
END $$;
