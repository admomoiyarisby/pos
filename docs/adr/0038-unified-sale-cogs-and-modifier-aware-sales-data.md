# 0038 — Unified Sale COGS and Modifier-Aware Data Penjualan

## Context

Sales reach the ledger through two item-level write paths:

- POS `createOrderCore` resolves the base BOM, child recipes, add-on modifiers
  and exclusions, sums their frozen ingredient cost into `orders.total_cogs`,
  and writes the `order_item_ingredients` snapshot.
- Data Penjualan `createSalesOrderCore` / `updateSalesOrderCore` had no modifier
  input at all. It priced the base menu from `recipes.total_cogs × quantity`
  and resolved stock from the recipe BOM without modifiers.

That split caused three problems:

1. A manual external-channel order with an add-on carried the add-on in its
   typed price but not in its HPP. Finance and Data Penjualan therefore
   disagreed about the same sale.
2. `updateSalesOrderCore` deleted and re-inserted every `order_items` row.
   `order_item_modifiers` cascaded away, so editing an order silently removed
   modifier cost while keeping the modifier price baked into `item.price`.
3. Partial exclusions reduced an ingredient's quantity but not its accumulated
   cost, so a line kept paying for food it did not use.

ADR 0030 documented the `recipes.total_cogs` basis for Data Penjualan; this
ADR supersedes that part of it. The per-line scaling and explicit residual
rules from ADR 0030/0031 remain in force.

## Decision

1. **One COGS basis.** Every item-level sale path calls
   `resolveNewItemIngredients(recipeId, quantity, selectedModifiers, {
includeCost: true })` and sums `ingredients[].cost` into the line and order
   COGS. `recipes.total_cogs` stays a menu-planning figure; it is no longer the
   ledger basis for manual sales.
2. **Modifiers are first-class in Data Penjualan.** The create/update payload
   accepts `selectedModifiers` (`groupId`, `modifierId`, `isExclusion`) per
   item. The UI reuses the POS modifier picker, backed by
   `getSalesRecipeModifiers`.
3. **Edits preserve modifiers by item id.** `selectedModifiers: undefined`
   means "keep the modifiers already attached to this item"; `[]` means
   "remove them". Changing an item's recipe while omitting the field is refused
   rather than silently carrying an unrelated modifier.
4. **Exclusion cost follows exclusion quantity.** The resolver subtracts
   `quantity × averageCost` when it applies an exclusion, so partial
   exclusions reduce HPP as well as stock.
5. **Analytics add-on quantities exclude exclusions.** A recipe-kind exclusion
   links a recipe too, but it is not a sold add-on portion.

## Consequences

- New and edited manual orders now include modifiers, child recipes, BOGO and
  partial exclusions in `orders.total_cogs`, matching POS.
- Historical manual orders keep their recorded HPP; modifiers that were never
  captured cannot be backfilled.
- `order_item_modifiers.cogs_at_transaction` and the price snapshot added by
  ADR 0039 now make per-modifier HPP/revenue reporting possible for new sales.
  Modifier cost is still correctly included in the parent line even where the
  split is unavailable (historical rows).
- The Data Penjualan form now needs the recipe list's `basePrice` and a
  modifier picker; both are read-only additions.

## References

- ADR 0020 — transaction-time consumption snapshots
- ADR 0030 / ADR 0031 — per-line scaling, frozen ingredient cost, residual
- `src/lib/server/sales-data.ts` — manual create/update + modifier picker
- `src/lib/server/ingredient-resolver.ts` — unified resolver and exclusion cost
- `src/lib/server/finance.ts` — analytics add-on query
