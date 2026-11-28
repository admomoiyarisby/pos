import { and, eq, inArray, type SQL } from "drizzle-orm";
import { branches, ingredients, ingredientBranches, stockOpnameItems } from "#/db/schema";
import { db } from "./db";
import { branchVisibleClause } from "./branch-visibility";

/**
 * "Which ingredients are in ONE branch's catalog" — the ONE definition.
 *
 * Before this module the question was answered in several places: the stock
 * opname trigger (flag gate + allow-list), the opname detail and print markers
 * (flag only), and the ingredient-master gap report (flag only). They drifted,
 * which is how a transfer could deliver an item the receiver never counts.
 *
 * A **Central** branch has no catalog gate at all — every ingredient is in
 * scope — so `branchCatalogClause` returns `undefined` and callers drop it from
 * the WHERE clause. That is the same convention `branchVisibleClause` uses.
 *
 * An **Outlet**'s catalog is two conditions ANDed:
 *
 *   1. `ingredients.is_branch_visible = true` — the branch-level flag
 *   2. the `ingredient_branches` allow-list for this branch
 *
 * Stock Opname is a HARD gate: every SO read and write path resolves its lines
 * through this clause (via `stockOpnameCatalogItemIds`), so an item the branch
 * does not name here can neither appear on the sheet nor move stock. The
 * write-side warnings in `outsideBranchCatalogItems` remain advisory — they
 * report a movement before stock lands, but do not refuse a legitimate one.
 */
export function branchCatalogClause(opts: {
  branchId: string;
  isOutlet: boolean;
}): SQL | undefined {
  if (!opts.isOutlet) return undefined;
  return and(
    eq(ingredients.isBranchVisible, true),
    branchVisibleClause({
      linkTable: ingredientBranches,
      linkRowId: ingredientBranches.ingredientId,
      rowId: ingredients.id,
      linkBranchId: ingredientBranches.branchId,
      currentBranchId: opts.branchId,
    }),
  );
}

/**
 * Which lines of an existing opname the branch is allowed to see and apply.
 *
 * The trigger writes a snapshot, but the hard guard is evaluated against the
 * CURRENT catalog: an ingredient flagged off (or unlinked) after the sheet was
 * triggered must disappear from the detail, the printout, the approval preview
 * and realize together. Filtering only the view would leave a line that moves
 * stock unseen — the exact failure the snapshot rule was meant to prevent.
 *
 * A Central branch has no catalog gate, so every line is returned.
 */
export async function stockOpnameCatalogItemIds(
  soId: string,
  branchId: string,
): Promise<Set<string>> {
  const [branch] = await db
    .select({ type: branches.type })
    .from(branches)
    .where(eq(branches.id, branchId))
    .limit(1);
  const catalog = branchCatalogClause({ branchId, isOutlet: branch?.type === "Outlet" });
  const rows = await db
    .select({ id: stockOpnameItems.id })
    .from(stockOpnameItems)
    .innerJoin(ingredients, eq(stockOpnameItems.ingredientId, ingredients.id))
    .where(and(eq(stockOpnameItems.stockOpnameId, soId), catalog));
  return new Set(rows.map((r) => r.id));
}

/**
 * Of the given ingredient ids, the ones that are NOT in one branch's catalog,
 * each named so a warning can be read.
 *
 * The write-side counterpart of the read-time marker. Every creation point
 * (Mutasi transfer, delivery note) calls this before stock lands, so the
 * disagreement is reported while it is still free to fix. A Central destination
 * has no catalog gate and returns nothing.
 *
 * WARN, NEVER BLOCK on the write side: every production case of this shape was
 * a legitimate movement ("stock awal"), so refusing it would have stopped real
 * work. The Stock Opname read/write side is different — there the same check is
 * a HARD gate through `stockOpnameCatalogItemIds`.
 */
export async function outsideBranchCatalogItems(
  branchId: string,
  ingredientIds: string[],
): Promise<Array<{ ingredientId: string; ingredientName: string }>> {
  const uniqueIds = [...new Set(ingredientIds)];
  if (uniqueIds.length === 0) return [];

  const [branch] = await db
    .select({ type: branches.type })
    .from(branches)
    .where(eq(branches.id, branchId))
    .limit(1);
  // Not an Outlet, or an unknown branch: no catalog gate to fall outside of.
  if (branch?.type !== "Outlet") return [];

  const catalogRows = await db
    .select({ id: ingredients.id })
    .from(ingredients)
    .where(branchCatalogClause({ branchId, isOutlet: true }));
  const inCatalog = new Set(catalogRows.map((r) => r.id));

  const outsideIds = uniqueIds.filter((id) => !inCatalog.has(id));
  if (outsideIds.length === 0) return [];

  const nameRows = await db
    .select({ id: ingredients.id, name: ingredients.name })
    .from(ingredients)
    .where(inArray(ingredients.id, outsideIds));
  const nameById = new Map(nameRows.map((r) => [r.id, r.name]));

  return outsideIds.map((id) => ({
    ingredientId: id,
    ingredientName: nameById.get(id) ?? id,
  }));
}
