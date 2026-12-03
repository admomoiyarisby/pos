import { db } from "#/lib/server/db";
import type * as schema from "#/db/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  recipes,
  recipeIngredients,
  recipeChildRecipes,
  recipeModifierExclusions,
  modifierIngredients,
  modifierRecipes,
  orderItemModifiers,
  orderItemExclusions,
  orderItemIngredients,
  orderItems,
  ingredients,
} from "#/db/schema";
import { eq, and, inArray, sql } from "drizzle-orm";

export type Db = NodePgDatabase<typeof schema>;

/** Transaction client type — same shape as the SCM effects `FsmTx`. */
export type DbTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Any database handle we accept — pooled db or an active transaction. */
export type DbOrTx = Db | DbTx;

// =============================================================================
// Types
// =============================================================================

export interface ResolvedIngredient {
  ingredientId: string;
  quantity: number; // positive = consumed, negative = excluded/restored
  ingredientName: string;
  cost?: number; // only when includeCost is true
  /**
   * The same quantity at *today's* average cost, next to `cost` which may be the
   * frozen sale-time value (ADR 0031). Both come from the same resolved
   * composition, so comparing them answers "what changed since the sale" per
   * line — including modifiers and exclusions, which a recipe-level figure
   * would miss. Only when `includeCost` is true.
   */
  currentCost?: number;
}

export interface ResolvedItemIngredients {
  /** Flat list of ingredient deltas for the order item */
  ingredients: ResolvedIngredient[];
  /** Exclusion records that must be persisted to orderItemExclusions */
  exclusionRecords: Array<{ ingredientId: string; quantity: number }>;
  /**
   * Where `cost` came from (ADR 0031): `"frozen"` = the row's stored
   * transaction-time cost; `"current"` = re-priced at today's average cost
   * because the row predates the cost column. Callers that reconcile to
   * `orders.total_cogs` only need to rescale the `"current"` ones.
   */
  costSource: "frozen" | "current";
}

// =============================================================================
// Helper — batch ingredient name fetch
// =============================================================================

async function fetchIngredientNames(
  ingredientIds: string[],
  tx?: DbOrTx,
): Promise<Map<string, string>> {
  if (ingredientIds.length === 0) return new Map();

  const conn = tx ?? db;
  const rows = await conn
    .select({ id: ingredients.id, name: ingredients.name })
    .from(ingredients)
    .where(inArray(ingredients.id, ingredientIds));

  const map = new Map<string, string>();
  for (const row of rows) {
    map.set(row.id, row.name);
  }
  return map;
}

interface IngredientMeta {
  name: string;
  averageCost: number;
}

/** Batch lookup of the name (and, when costing, the current average cost). */
async function fetchIngredientMeta(
  ingredientIds: string[],
  includeCost: boolean,
  conn: DbOrTx,
): Promise<Map<string, IngredientMeta>> {
  if (ingredientIds.length === 0) return new Map();

  const rows = await conn
    .select({ id: ingredients.id, name: ingredients.name, averageCost: ingredients.averageCost })
    .from(ingredients)
    .where(inArray(ingredients.id, ingredientIds));

  const map = new Map<string, IngredientMeta>();
  for (const row of rows) {
    map.set(row.id, {
      name: row.name,
      averageCost: includeCost ? Number(row.averageCost ?? 0) : 0,
    });
  }
  return map;
}

interface SnapshotRow {
  ingredientId: string;
  quantity: number;
  costAtTransaction: number | null;
}

/**
 * Build one item's resolution from its frozen snapshot rows (ADR 0020).
 *
 * Cost prefers the row's own `costAtTransaction` (ADR 0031) and only falls
 * back to `averageCost x quantity` for rows written before that column
 * existed. Signed quantities are preserved — an over-excluded ingredient nets
 * negative and must not be clamped, or every other share in the line inflates.
 */
function buildSnapshotResolution(
  rows: readonly SnapshotRow[],
  includeCost: boolean,
  meta: Map<string, IngredientMeta>,
): ResolvedItemIngredients {
  let allFrozen = includeCost;
  const ingredientsList: ResolvedIngredient[] = [];

  for (const row of rows) {
    if (row.quantity === 0) continue;
    const info = meta.get(row.ingredientId);
    const entry: ResolvedIngredient = {
      ingredientId: row.ingredientId,
      quantity: row.quantity,
      ingredientName: info?.name ?? row.ingredientId,
    };
    if (includeCost) {
      if (row.costAtTransaction != null) {
        entry.cost = row.costAtTransaction;
      } else {
        entry.cost = Math.round((info?.averageCost ?? 0) * row.quantity);
        allFrozen = false;
      }
      entry.currentCost = Math.round((info?.averageCost ?? 0) * row.quantity);
    }
    ingredientsList.push(entry);
  }

  return {
    ingredients: ingredientsList,
    exclusionRecords: [],
    costSource: allFrozen ? "frozen" : "current",
  };
}

// =============================================================================
// Helper — build flat ingredient list from recipe BOM
// =============================================================================

interface BOMEntry {
  recipeId: string;
  quantity: number;
}

async function resolveRecipeBOM(
  entries: BOMEntry[],
  addonModifierIds: string[],
  includeCost: boolean,
  /** Ordered quantity of the parent item. Both add-on kinds scale with it
   *  (order 2 → 2 × the modifier's ingredient / the add-on recipe's BOM), so
   *  stock, COGS, and the void restore all move together. Note this is the
   *  *ordered* quantity, not the BOGO-effective one: ordering 2 of a BOGO dish
   *  still carries 2 of the add-on. */
  itemQuantity: number,
  tx?: DbOrTx,
): Promise<Map<string, { qty: number; cost: number }>> {
  const ingredientMap = new Map<string, { qty: number; cost: number }>();

  // Collect all recipe IDs
  const recipeIds = entries.map((e) => e.recipeId);

  if (recipeIds.length === 0) return ingredientMap;

  // Batch-fetch recipe ingredients for all involved recipes
  const baseSelect = {
    recipeId: recipeIngredients.recipeId,
    ingredientId: recipeIngredients.ingredientId,
    qty: recipeIngredients.quantity,
  };

  const conn = tx ?? db;
  const recipeIngs = await conn
    .select({
      ...baseSelect,
      cost: includeCost ? ingredients.averageCost : sql<number | null>`null`,
    })
    .from(recipeIngredients)
    .leftJoin(ingredients, eq(recipeIngredients.ingredientId, ingredients.id))
    .where(inArray(recipeIngredients.recipeId, recipeIds));

  // Accumulate per recipe entry
  for (const entry of entries) {
    for (const ing of recipeIngs.filter((r) => r.recipeId === entry.recipeId)) {
      const totalQty = ing.qty * entry.quantity;
      const existing = ingredientMap.get(ing.ingredientId) ?? { qty: 0, cost: 0 };
      existing.qty += totalQty;
      if (ing.cost != null) {
        existing.cost = existing.cost + ing.cost * totalQty;
      }
      ingredientMap.set(ing.ingredientId, existing);
    }
  }

  // Batch-fetch modifier ingredients
  if (addonModifierIds.length > 0) {
    const modBaseSelect = {
      modifierId: modifierIngredients.modifierId,
      ingredientId: modifierIngredients.ingredientId,
      qty: modifierIngredients.quantity,
    };

    const modIngs = await conn
      .select({
        ...modBaseSelect,
        cost: includeCost ? ingredients.averageCost : sql<number | null>`null`,
      })
      .from(modifierIngredients)
      .leftJoin(ingredients, eq(modifierIngredients.ingredientId, ingredients.id))
      .where(inArray(modifierIngredients.modifierId, addonModifierIds));

    // Scale by the parent item's ordered quantity — the add-on is chosen once
    // for the line but is consumed once per ordered unit (order 3 → 3 × qty).
    for (const mi of modIngs) {
      const totalQty = mi.qty * itemQuantity;
      const existing = ingredientMap.get(mi.ingredientId) ?? { qty: 0, cost: 0 };
      existing.qty += totalQty;
      if (mi.cost != null) {
        existing.cost = existing.cost + mi.cost * totalQty;
      }
      ingredientMap.set(mi.ingredientId, existing);
    }

    const modRecipes = await conn
      .select({
        modifierId: modifierRecipes.modifierId,
        recipeId: modifierRecipes.recipeId,
        quantity: modifierRecipes.quantity,
      })
      .from(modifierRecipes)
      .where(inArray(modifierRecipes.modifierId, addonModifierIds));

    // A recipe add-on consumes the add-on recipe's BOM, including its child recipes.
    // Scaled by the parent item's *ordered* quantity (not the BOGO-effective
    // one): ordering 2 of a dish carries 2 of the add-on recipe's BOM.
    for (const mr of modRecipes) {
      const childLinks = await conn
        .select()
        .from(recipeChildRecipes)
        .where(eq(recipeChildRecipes.parentRecipeId, mr.recipeId));
      const addonQuantity = mr.quantity * itemQuantity;
      const recipeEntries: BOMEntry[] = [
        { recipeId: mr.recipeId, quantity: addonQuantity },
        ...childLinks.map((link) => ({
          recipeId: link.childRecipeId,
          quantity: link.quantity * addonQuantity,
        })),
      ];
      // recipeEntries are already scaled above and `[]` requests no add-on
      // modifiers, so itemQuantity is inert on this recursive resolve.
      const addOnIngredients = await resolveRecipeBOM(
        recipeEntries,
        [],
        includeCost,
        itemQuantity,
        tx,
      );
      for (const [ingredientId, data] of addOnIngredients) {
        const existing = ingredientMap.get(ingredientId) ?? { qty: 0, cost: 0 };
        existing.qty += data.qty;
        existing.cost += data.cost;
        ingredientMap.set(ingredientId, existing);
      }
    }
  }

  return ingredientMap;
}

/**
 * Current BOM cost of one unit of each recipe, including one level of child
 * recipes — the same composition `resolveRecipeBOM` uses for a recipe-kind
 * add-on. Modifiers are deliberately not applied: this prices the add-on menu
 * itself, not the parent line that carries it.
 */
export async function resolveRecipeUnitCosts(
  recipeIds: readonly string[],
  opts?: { tx?: DbOrTx },
): Promise<Map<string, number>> {
  const ids = [...new Set(recipeIds)];
  const result = new Map<string, number>();
  if (ids.length === 0) return result;
  const conn = opts?.tx ?? db;

  const directRows = await conn
    .select({
      recipeId: recipeIngredients.recipeId,
      quantity: recipeIngredients.quantity,
      averageCost: ingredients.averageCost,
    })
    .from(recipeIngredients)
    .leftJoin(ingredients, eq(recipeIngredients.ingredientId, ingredients.id))
    .where(inArray(recipeIngredients.recipeId, ids));

  const childLinks = await conn
    .select()
    .from(recipeChildRecipes)
    .where(inArray(recipeChildRecipes.parentRecipeId, ids));

  const childIds = [...new Set(childLinks.map((link) => link.childRecipeId))];
  const childRows =
    childIds.length > 0
      ? await conn
          .select({
            recipeId: recipeIngredients.recipeId,
            quantity: recipeIngredients.quantity,
            averageCost: ingredients.averageCost,
          })
          .from(recipeIngredients)
          .leftJoin(ingredients, eq(recipeIngredients.ingredientId, ingredients.id))
          .where(inArray(recipeIngredients.recipeId, childIds))
      : [];

  for (const recipeId of ids) {
    let cost = 0;
    for (const row of directRows) {
      if (row.recipeId !== recipeId) continue;
      cost += (row.averageCost ?? 0) * row.quantity;
    }
    for (const link of childLinks) {
      if (link.parentRecipeId !== recipeId) continue;
      for (const row of childRows) {
        if (row.recipeId !== link.childRecipeId) continue;
        cost += (row.averageCost ?? 0) * row.quantity * link.quantity;
      }
    }
    result.set(recipeId, cost);
  }
  return result;
}

export interface ModifierCostInput {
  modifierId: string;
  isExclusion?: boolean;
}

/**
 * Per ordered unit rupiah cost of each selected modifier, signed: add-ons add,
 * exclusions subtract. Mirrors the quantities/scale `resolveNewItemIngredients`
 * uses (add-ons scale with ordered quantity, exclusions with the BOGO-effective
 * quantity), so `order_item_modifiers.cogs_at_transaction` splits the line
 * without drifting from `orders.total_cogs`.
 */
export async function resolveModifierCosts(
  recipeId: string,
  quantity: number,
  selectedModifiers: readonly ModifierCostInput[],
  opts?: { includeCost?: boolean; tx?: DbOrTx },
): Promise<Map<string, number>> {
  const includeCost = opts?.includeCost ?? true;
  const result = new Map<string, number>();
  if (!includeCost || quantity <= 0 || selectedModifiers.length === 0) return result;
  const conn = opts?.tx ?? db;
  const lineCost = new Map<string, number>();
  const add = (modifierId: string, cost: number) => {
    lineCost.set(modifierId, (lineCost.get(modifierId) ?? 0) + cost);
  };

  const addonIds = [
    ...new Set(selectedModifiers.filter((m) => !m.isExclusion).map((m) => m.modifierId)),
  ];
  const exclusionIds = [
    ...new Set(selectedModifiers.filter((m) => m.isExclusion).map((m) => m.modifierId)),
  ];

  if (addonIds.length > 0) {
    const modifierIngredientsRows = await conn
      .select({
        modifierId: modifierIngredients.modifierId,
        quantity: modifierIngredients.quantity,
        averageCost: ingredients.averageCost,
      })
      .from(modifierIngredients)
      .leftJoin(ingredients, eq(modifierIngredients.ingredientId, ingredients.id))
      .where(inArray(modifierIngredients.modifierId, addonIds));

    for (const row of modifierIngredientsRows) {
      add(row.modifierId, (row.averageCost ?? 0) * row.quantity * quantity);
    }

    const modifierRecipeRows = await conn
      .select({
        modifierId: modifierRecipes.modifierId,
        recipeId: modifierRecipes.recipeId,
        quantity: modifierRecipes.quantity,
      })
      .from(modifierRecipes)
      .where(inArray(modifierRecipes.modifierId, addonIds));

    if (modifierRecipeRows.length > 0) {
      const unitCosts = await resolveRecipeUnitCosts(
        modifierRecipeRows.map((row) => row.recipeId),
        opts,
      );
      for (const row of modifierRecipeRows) {
        add(row.modifierId, (unitCosts.get(row.recipeId) ?? 0) * row.quantity * quantity);
      }
    }
  }

  if (exclusionIds.length > 0) {
    const [recipe] = await conn
      .select({ isBOGO: recipes.isBOGO })
      .from(recipes)
      .where(eq(recipes.id, recipeId))
      .limit(1);
    const effectiveQuantity = recipe?.isBOGO ? quantity * 2 : quantity;

    const exclusionRows = await conn
      .select({
        modifierId: recipeModifierExclusions.modifierId,
        quantity: recipeModifierExclusions.quantity,
        averageCost: ingredients.averageCost,
      })
      .from(recipeModifierExclusions)
      .leftJoin(ingredients, eq(recipeModifierExclusions.ingredientId, ingredients.id))
      .where(
        and(
          eq(recipeModifierExclusions.recipeId, recipeId),
          inArray(recipeModifierExclusions.modifierId, exclusionIds),
        ),
      );

    for (const row of exclusionRows) {
      add(row.modifierId, -(row.averageCost ?? 0) * row.quantity * effectiveQuantity);
    }
  }

  for (const modifier of selectedModifiers) {
    result.set(
      modifier.modifierId,
      Math.round((lineCost.get(modifier.modifierId) ?? 0) / quantity),
    );
  }
  return result;
}

// =============================================================================
// Function A — For createOrder flow (resolves from client input)
// =============================================================================

export async function resolveNewItemIngredients(
  recipeId: string,
  quantity: number,
  selectedModifiers?: Array<{ modifierId: string; isExclusion?: boolean }>,
  opts?: { includeCost?: boolean; tx?: DbOrTx },
): Promise<ResolvedItemIngredients> {
  const includeCost = opts?.includeCost ?? false;
  const tx = opts?.tx;
  const conn = tx ?? db;
  const modifiers = selectedModifiers ?? [];

  // 1. Check if the recipe is BOGO — effective quantity is doubled
  const [recipe] = await conn
    .select({ isBOGO: recipes.isBOGO })
    .from(recipes)
    .where(eq(recipes.id, recipeId))
    .limit(1);
  const effectiveQuantity = recipe?.isBOGO ? quantity * 2 : quantity;

  // 2. Resolve child recipes for bundling
  const childLinks = await conn
    .select()
    .from(recipeChildRecipes)
    .where(eq(recipeChildRecipes.parentRecipeId, recipeId));

  // 3. Build BOM entries: parent + children, using effective quantity
  const bomEntries: BOMEntry[] = [
    { recipeId, quantity: effectiveQuantity },
    ...childLinks.map((link) => ({
      recipeId: link.childRecipeId,
      quantity: link.quantity * effectiveQuantity,
    })),
  ];

  // 3. Separate modifier IDs: add-ons vs exclusions
  const addonModifierIds = modifiers.filter((m) => !m.isExclusion).map((m) => m.modifierId);

  const exclusionModIds = modifiers.filter((m) => m.isExclusion).map((m) => m.modifierId);

  // 4. Resolve BOM (recipe ingredients + modifier add-ons)
  const ingredientMap = await resolveRecipeBOM(
    bomEntries,
    addonModifierIds,
    includeCost,
    quantity,
    tx,
  );

  // 5. Fetch exclusion records
  const exclusionRecords: Array<{ ingredientId: string; quantity: number }> = [];
  if (exclusionModIds.length > 0) {
    const exclusions = await conn
      .select({
        modifierId: recipeModifierExclusions.modifierId,
        ingredientId: recipeModifierExclusions.ingredientId,
        quantity: recipeModifierExclusions.quantity,
        averageCost: ingredients.averageCost,
      })
      .from(recipeModifierExclusions)
      .leftJoin(ingredients, eq(recipeModifierExclusions.ingredientId, ingredients.id))
      .where(
        and(
          eq(recipeModifierExclusions.recipeId, recipeId),
          inArray(recipeModifierExclusions.modifierId, exclusionModIds),
        ),
      );

    for (const ex of exclusions) {
      const totalQty = ex.quantity * effectiveQuantity;
      exclusionRecords.push({
        ingredientId: ex.ingredientId,
        quantity: totalQty,
      });

      // Add as negative quantity in ingredient map. Cost follows the quantity:
      // a partial exclusion ("less rice") must also remove that portion's
      // rupiah cost, otherwise the line keeps paying for food it never uses.
      const existing = ingredientMap.get(ex.ingredientId) ?? { qty: 0, cost: 0 };
      existing.qty -= totalQty;
      if (includeCost) {
        existing.cost -= (ex.averageCost ?? 0) * totalQty;
      }
      ingredientMap.set(ex.ingredientId, existing);
    }
  }

  // 6. Fetch ingredient names
  const ingredientIds = [...ingredientMap.keys()];
  const nameMap = await fetchIngredientNames(ingredientIds, tx);

  // 7. Build result
  const ingredientsList: ResolvedIngredient[] = [];
  for (const [id, data] of ingredientMap) {
    if (data.qty === 0) continue;

    const entry: ResolvedIngredient = {
      ingredientId: id,
      quantity: data.qty,
      ingredientName: nameMap.get(id) ?? id,
    };
    if (includeCost) {
      // cost per unit, not total
      entry.cost = Math.round(data.cost);
      // Live BOM at today's cost — identical to `cost` here, since this path
      // never had a sale-time price to freeze.
      entry.currentCost = Math.round(data.cost);
    }
    ingredientsList.push(entry);
  }

  return {
    ingredients: ingredientsList,
    exclusionRecords,
    // Costs come from the live BOM, i.e. today's average cost.
    costSource: "current",
  };
}

// =============================================================================
// Function B — For voidOrder / edit / delete restore flows (resolves from
// persisted DB state)
//
// ADR 0020: the transaction-time snapshot written by `createOrderCore` /
// `createSalesOrderCore` is authoritative — replaying it makes a restore put
// back exactly what the sale deducted, no matter how the recipe changed since.
// ADR 0031 extends the snapshot with each row's rupiah cost, so reports no
// longer re-price history.
//
// Only orders created before the snapshot existed (no rows) fall back to
// re-resolving the live BOM, which is the drift ADR 0020 removes; those
// fallback resolutions are warned so they can be reconciled manually.
// =============================================================================

/** Live-BOM fallback for an order item with no snapshot rows (pre-ADR 0020). */
async function resolveLiveFallback(
  orderItem: typeof orderItems.$inferSelect,
  includeCost: boolean,
  conn: DbOrTx,
): Promise<ResolvedItemIngredients> {
  const { id: orderItemId, recipeId, quantity } = orderItem;

  // BOGO — effective quantity is doubled
  const [recipe] = await conn
    .select({ isBOGO: recipes.isBOGO })
    .from(recipes)
    .where(eq(recipes.id, recipeId))
    .limit(1);
  const effectiveQuantity = recipe?.isBOGO ? quantity * 2 : quantity;

  // Modifiers and exclusions from the persisted rows
  const [persistedMods, persistedExclusions] = await Promise.all([
    conn
      .select({ modifierId: orderItemModifiers.modifierId })
      .from(orderItemModifiers)
      .where(eq(orderItemModifiers.orderItemId, orderItemId)),
    conn.select().from(orderItemExclusions).where(eq(orderItemExclusions.orderItemId, orderItemId)),
  ]);

  // BOM: parent recipe + children, using effective quantity
  const childLinks = await conn
    .select()
    .from(recipeChildRecipes)
    .where(eq(recipeChildRecipes.parentRecipeId, recipeId));

  const bomEntries: BOMEntry[] = [
    { recipeId, quantity: effectiveQuantity },
    ...childLinks.map((link) => ({
      recipeId: link.childRecipeId,
      quantity: link.quantity * effectiveQuantity,
    })),
  ];

  // All persisted modifiers are assumed to be add-ons
  const addonModifierIds = persistedMods.map((m) => m.modifierId);

  const ingredientMap = await resolveRecipeBOM(
    bomEntries,
    addonModifierIds,
    includeCost,
    quantity,
    conn,
  );

  // Apply exclusions (re-deduct what was excluded during void restore)
  // In voidOrder, we need to NOT restore excluded ingredients — they weren't consumed.
  // The caller will do: inv.quantity + entry.quantity
  // So exclusions should have NEGATIVE quantity (meaning: subtract when restoring)
  const exclusionRecords: Array<{ ingredientId: string; quantity: number }> = [];
  for (const ex of persistedExclusions) {
    exclusionRecords.push({
      ingredientId: ex.ingredientId,
      quantity: ex.quantity,
    });

    const existing = ingredientMap.get(ex.ingredientId) ?? { qty: 0, cost: 0 };
    existing.qty -= ex.quantity; // don't restore excluded ingredients
    ingredientMap.set(ex.ingredientId, existing);
  }

  const ingredientIds = [...ingredientMap.keys()];
  const nameMap = await fetchIngredientNames(ingredientIds, conn);

  const ingredientsList: ResolvedIngredient[] = [];
  for (const [id, data] of ingredientMap) {
    if (data.qty === 0) continue;

    const entry: ResolvedIngredient = {
      ingredientId: id,
      quantity: data.qty,
      ingredientName: nameMap.get(id) ?? id,
    };
    if (includeCost) {
      entry.cost = Math.round(data.cost);
      // Re-priced at today's cost either way, so `currentCost` matches.
      entry.currentCost = Math.round(data.cost);
    }
    ingredientsList.push(entry);
  }

  return {
    ingredients: ingredientsList,
    exclusionRecords,
    // Re-priced at today's average cost, so callers that must match the
    // ledger's HPP need to rescale this line to its recorded COGS.
    costSource: "current",
  };
}

/**
 * Resolve one or many order items in a bounded number of queries.
 *
 * The finance HPP breakdown needs every line of a day; calling
 * `resolvePersistedItemIngredients` per line would issue ~4 round trips each.
 * This batches the snapshot, ingredient-name and average-cost lookups.
 * Item ids with no snapshot still take the warned per-item live fallback.
 */
export async function resolvePersistedItemsIngredients(
  orderItemIds: readonly string[],
  opts?: { includeCost?: boolean; tx?: DbOrTx },
): Promise<Map<string, ResolvedItemIngredients>> {
  const includeCost = opts?.includeCost ?? false;
  const conn = opts?.tx ?? db;
  const result = new Map<string, ResolvedItemIngredients>();
  if (orderItemIds.length === 0) return result;

  const ids = [...new Set(orderItemIds)];

  const [items, snapshotRows] = await Promise.all([
    conn.select().from(orderItems).where(inArray(orderItems.id, ids)),
    conn
      .select({
        orderItemId: orderItemIngredients.orderItemId,
        ingredientId: orderItemIngredients.ingredientId,
        quantity: orderItemIngredients.quantity,
        costAtTransaction: orderItemIngredients.costAtTransaction,
      })
      .from(orderItemIngredients)
      .where(inArray(orderItemIngredients.orderItemId, ids)),
  ]);

  const byItem = new Map<string, SnapshotRow[]>();
  for (const row of snapshotRows) {
    const list = byItem.get(row.orderItemId) ?? [];
    list.push({
      ingredientId: row.ingredientId,
      quantity: row.quantity,
      costAtTransaction: row.costAtTransaction,
    });
    byItem.set(row.orderItemId, list);
  }

  // One metadata lookup for every ingredient that appears in any snapshot.
  const meta = await fetchIngredientMeta(
    [...new Set(snapshotRows.map((r) => r.ingredientId))],
    includeCost,
    conn,
  );

  for (const item of items) {
    const rows = byItem.get(item.id);
    if (rows && rows.length > 0) {
      result.set(item.id, buildSnapshotResolution(rows, includeCost, meta));
      continue;
    }
    console.warn(
      `[resolvePersistedItemsIngredients] order item ${item.id} has no order_item_ingredients snapshot ` +
        `(created before ADR 0020) — falling back to live BOM resolution; a restore of this item ` +
        `may not equal its original deduction if the recipe was edited since.`,
    );
    result.set(item.id, await resolveLiveFallback(item, includeCost, conn));
  }

  return result;
}

export async function resolvePersistedItemIngredients(
  orderItemId: string,
  opts?: { includeCost?: boolean; tx?: DbOrTx },
): Promise<ResolvedItemIngredients> {
  const includeCost = opts?.includeCost ?? false;
  const conn = opts?.tx ?? db;

  const [orderItem] = await conn
    .select()
    .from(orderItems)
    .where(eq(orderItems.id, orderItemId))
    .limit(1);

  if (!orderItem) {
    throw new Error(`Order item not found: ${orderItemId}`);
  }

  const snapshot = await conn
    .select({
      ingredientId: orderItemIngredients.ingredientId,
      quantity: orderItemIngredients.quantity,
      costAtTransaction: orderItemIngredients.costAtTransaction,
    })
    .from(orderItemIngredients)
    .where(eq(orderItemIngredients.orderItemId, orderItemId));

  if (snapshot.length > 0) {
    const meta = await fetchIngredientMeta(
      [...new Set(snapshot.map((r) => r.ingredientId))],
      includeCost,
      conn,
    );
    return buildSnapshotResolution(snapshot, includeCost, meta);
  }

  console.warn(
    `[resolvePersistedItemIngredients] order item ${orderItemId} has no order_item_ingredients snapshot ` +
      `(created before ADR 0020) — falling back to live BOM resolution; a restore of this item ` +
      `may not equal its original deduction if the recipe was edited since.`,
  );

  return resolveLiveFallback(orderItem, includeCost, conn);
}
