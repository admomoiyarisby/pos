# 0039 — Per-Modifier Cost and Price Snapshot

## Context

ADR 0038 unified sale COGS and made Data Penjualan modifier-aware. Modifier
cost is correct in the parent line, but `order_item_modifiers.cogs_at_transaction`
was never written and the table had no price column. Two consequences:

- Finance could not split a line's HPP into "base menu" vs "add-on menu".
  A recipe-kind add-on such as Es Teh was visible in analytics quantities but
  its cost stayed buried inside the parent bowl's finance row.
- No report could reconstruct what a modifier sold for. Reading
  `modifiers.price` gives today's price, which rewrites history after a menu
  price change.

## Decision

1. **Write modifier COGS at sale time.**
   `resolveModifierCosts(recipeId, quantity, selectedModifiers)` returns one
   signed, per-ordered-unit rupiah value per option:
   - ingredient-kind add-on: `quantity × ingredient.averageCost`
   - recipe-kind add-on: add-on recipe BOM × `modifierRecipes.quantity`
   - exclusion: negative, scaled by the BOGO-effective quantity

   Both POS `createOrderCore` and Data Penjualan create/update write it to
   `order_item_modifiers.cogs_at_transaction`.

2. **Freeze the modifier selling price.**
   New nullable column `order_item_modifiers.price_at_transaction`. The POS
   payload's `selectedModifiers[].price` and the Data Penjualan picker's
   `CartModifier.price` feed it. Editing an order preserves the old price for a
   modifier that survives on the same item; only a newly added option takes the
   current price. `NULL` marks pre-migration rows.

3. **Split recipe-kind add-ons in “HPP per Menu”.**
   The finance breakdown subtracts a non-exclusion recipe-kind modifier's
   frozen cost from the parent menu and emits a separate row for the add-on
   recipe. Add-on quantity is `orderItem.quantity × modifierRecipes.quantity`,
   matching analytics. Current cost comes from `resolveRecipeUnitCosts`, which
   prices the add-on recipe BOM + one level of child recipes without BOGO.
   Ingredient-kind modifiers and exclusions stay inside the parent: they have
   no separate menu identity.

## Consequences

- A new sale's finance menu table shows the add-on as its own line, with its
  own frozen and current HPP, while the ingredient table remains unchanged.
- Historical modifier rows keep `price_at_transaction = NULL` and stay split
  inside the parent; no historical price is invented.
- Per-modifier revenue reporting becomes possible for new sales but not for
  historical ones. Dashboard Analitik's “Modifier Terjual” table reads
  `price_at_transaction × order_items.quantity` and the matching frozen cost.
- `cogs_at_transaction = 0` on pre-migration rows is "unknown", not "free".
  The split ignores rows with a NULL price so it never renders a zero-cost
  add-on that was actually charged.

## References

- ADR 0020 — transaction-time consumption snapshots
- ADR 0031 — frozen ingredient cost
- ADR 0038 — unified sale COGS and modifier-aware Data Penjualan
- `drizzle/0072_order_item_modifier_price.sql`
- `src/lib/server/ingredient-resolver.ts` — `resolveModifierCosts`, `resolveRecipeUnitCosts`
- `src/lib/server/finance.ts` — “HPP per Menu” split
