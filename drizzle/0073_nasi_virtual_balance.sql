-- Nasi Putih is a count-only (virtual) Stock Opname item.
--
-- The feature added `is_nasi`, but the column defaults to false and the original
-- migration never backfilled the existing Nasi Putih row. In production that row
-- can still be false, so SO treats Nasi as an ordinary stock item and applies the
-- variance to its (legacy) inventory balance — the "input 1.816 became 0" report.
--
-- Mark it explicitly. Use both the stable code and the name so a renamed code
-- still gets picked up.
UPDATE "ingredients"
SET "is_nasi" = true
WHERE ("code" = 'ING-NASI' OR "name" = 'Nasi Putih')
  AND "is_nasi" = false;

-- Nasi is virtual: it has no real stock balance. Any legacy inventory row is
-- noise, and leaving it non-zero poisons the SO snapshot (`system_stock`), which
-- makes the conversion baseline wrong. Zero each row and write one auditable
-- ADJ ledger row per branch so the cleanup is explainable in Kartu Stok.
--
-- This does NOT retroactively convert already-realized Nasi SOs. A realized SO
-- that ran while `is_nasi` was false adjusted the Nasi row as a normal item and
-- never deducted the raw equivalents; audit those SOs separately before closing
-- the period.
DO $$
DECLARE
  r RECORD;
  ref TEXT := 'ADJ-NASI-VIRTUAL-' || to_char(now() AT TIME ZONE 'Asia/Jakarta', 'YYYYMMDDHH24MISS');
BEGIN
  FOR r IN
    SELECT i."id", i."branch_id", i."ingredient_id", i."quantity"
    FROM "inventory" i
    JOIN "ingredients" ing ON ing."id" = i."ingredient_id"
    WHERE (ing."code" = 'ING-NASI' OR ing."name" = 'Nasi Putih')
      AND i."quantity" <> 0
  LOOP
    INSERT INTO "stock_ledger"
      ("branch_id", "ingredient_id", "type", "quantity", "balance", "reference", "notes")
    VALUES (
      r."branch_id",
      r."ingredient_id",
      CASE WHEN r."quantity" > 0 THEN 'OUT'::stock_ledger_type ELSE 'IN'::stock_ledger_type END,
      ABS(r."quantity"),
      0,
      ref,
      'Nasi Putih is a count-only virtual item; legacy balance cleared'
    );

    UPDATE "inventory"
    SET "quantity" = 0, "last_updated" = now()
    WHERE "id" = r."id";
  END LOOP;
END $$;
