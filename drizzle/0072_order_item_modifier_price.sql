-- ADR 0039 — freeze modifier price and populate modifier COGS at sale time.
--
-- `order_item_modifiers.cogs_at_transaction` existed since 0000 but was never
-- written, so no report could split a line's HPP into base menu vs add-on.
-- This migration adds the matching price snapshot; write paths now fill both
-- columns (per ordered unit, signed for exclusions). NULL price marks rows
-- written before this migration, so historical modifier revenue stays unknown
-- rather than being invented from the current price.

ALTER TABLE "order_item_modifiers"
  ADD COLUMN IF NOT EXISTS "price_at_transaction" integer;

COMMENT ON COLUMN "order_item_modifiers"."cogs_at_transaction" IS
  'Per ordered unit, signed rupiah cost of this modifier at sale time (ADR 0039). Positive add-on, negative exclusion, 0 on pre-migration rows.';

COMMENT ON COLUMN "order_item_modifiers"."price_at_transaction" IS
  'Per ordered unit selling price at sale time (ADR 0039). NULL on pre-migration rows.';
