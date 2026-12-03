import { createServerFn } from "@tanstack/react-start";
import { db } from "#/lib/server/db";
import {
  recipes,
  recipeBrands,
  brands,
  recipeIngredients,
  recipeChildRecipes,
  recipeModifierGroups,
  modifierGroups,
  modifiers,
  modifierIngredients,
  modifierRecipes,
  inventory,
  stockLedger,
  orders,
  orderItems,
  orderItemModifiers,
  orderItemExclusions,
  orderItemIngredients,
  recipeModifierExclusions,
  recipeBranches,
  shifts,
  shiftSessions,
  shiftEdits,
  platformFees,
  branches,
  categories,
  systemNotifications,
  areaManagerBranches,
  printRequests,
  cancelRequests,
  users,
  auditLogs,
  ORDER_CHANNEL_VALUES,
} from "#/db/schema";
import { eq, and, ne, desc, gte, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { requireAuth, requireRole, getCurrentUserRaw } from "./auth";
import { requireOpenPeriod } from "./period-lock";
import type { AppUser } from "./auth";
import { modifierDisplayName } from "#/lib/pos-utils";
import { branchVisibleClause, getEffectiveBranchId } from "#/lib/server/branch-visibility";
import { logSystemAction, logAudit } from "./logging";
import { transitionOrder, transitionOrderTx } from "./order-fsm";
import { cancelRequestLifecycle, printRequestLifecycle } from "#/lib/lifecycles";
import {
  ORDER_STATUS_EVENT,
  ORDER_TARGET_STATUSES,
  type OrderTargetStatus,
} from "#/lib/order-lifecycle";
import { shiftEventAllowed } from "#/lib/shift-lifecycle";
import { resolveModifierCosts, resolveNewItemIngredients } from "./ingredient-resolver";
import { ensureInventoryRow } from "./sales-data";
import {
  DUPLICATE_ORDER_WINDOW_MINUTES,
  findDuplicateOrderMatches,
  hasBlockingDuplicate,
  normalizeOrderCode,
  type DuplicateOrderCandidate,
  type DuplicateOrderLine,
  type DuplicateOrderMatch,
} from "#/lib/duplicate-order";
import { toDateInputValue } from "#/lib/utils";
import { z } from "zod";

export const getPosMenu = createServerFn({ method: "GET" })
  .validator(
    (data: { branchId?: string; brandId?: string; categoryId?: string; search?: string }) => data,
  )
  .handler(async ({ data }) => {
    await requireAuth();
    const user = await getCurrentUserRaw();

    // Central admins can preview the selected POS branch. Branch admins stay
    // bound to their session branch so the client cannot switch their scope.
    let currentBranchId = getEffectiveBranchId({
      role: user?.role ?? "branch_admin",
      sessionBranchId: user?.branchId,
      requestedBranchId: data.branchId,
    });

    // Area managers may only operate the POS at a branch they supervise; a
    // requested branch outside their assignment falls back to no branch filter.
    if (user?.role === "area_manager") {
      const assigned = user?.assignedBranches ?? [];
      currentBranchId =
        data.branchId && assigned.includes(data.branchId) ? data.branchId : undefined;
    }

    // A recipe with no recipe_branches rows is visible everywhere; otherwise
    // it is visible only at the effective branch.
    const whereConditions: Array<ReturnType<typeof eq>> = [eq(recipes.status, "Active")];
    const branchClause = branchVisibleClause({
      linkTable: recipeBranches,
      linkRowId: recipeBranches.recipeId,
      rowId: recipes.id,
      linkBranchId: recipeBranches.branchId,
      currentBranchId,
    });
    if (branchClause) whereConditions.push(branchClause);

    const result = await db
      .select({
        id: recipes.id,
        code: recipes.code,
        name: recipes.name,
        alias: recipes.alias,
        imageUrl: recipes.imageUrl,
        categoryId: recipes.categoryId,
        categoryName: categories.name,
        basePrice: recipes.basePrice,
        isBOGO: recipes.isBOGO,
        isStaffMeal: recipes.isStaffMeal,
        status: recipes.status,
      })
      .from(recipes)
      .leftJoin(categories, eq(recipes.categoryId, categories.id))
      .where(and(...whereConditions))
      .orderBy(recipes.name);

    const recipeIds = result.map((r) => r.id);

    // Batch fetch all related data
    const [brandLinks, modGroupLinks, allRecipeIngredients, childLinks] = await Promise.all([
      recipeIds.length > 0
        ? db
            .select({
              recipeId: recipeBrands.recipeId,
              brandId: recipeBrands.brandId,
              brandName: brands.name,
            })
            .from(recipeBrands)
            .leftJoin(brands, eq(recipeBrands.brandId, brands.id))
            .where(inArray(recipeBrands.recipeId, recipeIds))
        : [],
      recipeIds.length > 0
        ? db
            .select({
              recipeId: recipeModifierGroups.recipeId,
              modifierGroupId: recipeModifierGroups.modifierGroupId,
              groupName: modifierGroups.name,
              minSelection: modifierGroups.minSelection,
              maxSelection: modifierGroups.maxSelection,
            })
            .from(recipeModifierGroups)
            .leftJoin(modifierGroups, eq(recipeModifierGroups.modifierGroupId, modifierGroups.id))
            // ADR-0009 mirror: tombstoned (soft-deleted) modifier groups never
            // appear in the POS modifier modal.
            .where(
              and(
                inArray(recipeModifierGroups.recipeId, recipeIds),
                isNull(modifierGroups.deletedAt),
              ),
            )
            // Honor the manual group order set on /modifier-groups so the POS
            // ModifierModal shows groups in the operator's chosen order.
            .orderBy(modifierGroups.sortOrder)
        : [],
      recipeIds.length > 0
        ? db.select().from(recipeIngredients).where(inArray(recipeIngredients.recipeId, recipeIds))
        : [],
      recipeIds.length > 0
        ? db
            .select()
            .from(recipeChildRecipes)
            .where(inArray(recipeChildRecipes.parentRecipeId, recipeIds))
        : [],
    ]);

    const groupIds = [...new Set(modGroupLinks.map((m) => m.modifierGroupId))];
    const allModifiers =
      groupIds.length > 0
        ? await db
            .select({
              id: modifiers.id,
              modifierGroupId: modifiers.modifierGroupId,
              code: modifiers.code,
              name: modifiers.name,
              alias: modifiers.alias,
              price: modifiers.price,
              isExclusion: modifiers.isExclusion,
              kind: modifiers.kind,
            })
            .from(modifiers)
            .where(inArray(modifiers.modifierGroupId, groupIds))
            // Honor the manual sort order set on /modifier-groups so the POS
            // ModifierModal renders modifiers in the operator's chosen order.
            .orderBy(modifiers.sortOrder)
        : [];

    const allModifierIds = [...new Set(allModifiers.map((m) => m.id))];
    const allExclusions =
      allModifierIds.length > 0
        ? await db
            .select()
            .from(recipeModifierExclusions)
            .where(inArray(recipeModifierExclusions.modifierId, allModifierIds))
        : [];

    // Per-option stock for ingredient/recipe-kind options (ADR-0014). The
    // option's BOM (linked ingredient, or linked recipe + its children) is
    // compared against the branch's inventory to yield available servings.
    // Text options carry no stock. Batch-fetch everything involved.
    const [modIngLinks, modRecipeLinks] = await Promise.all([
      allModifierIds.length > 0
        ? db
            .select()
            .from(modifierIngredients)
            .where(inArray(modifierIngredients.modifierId, allModifierIds))
        : [],
      allModifierIds.length > 0
        ? db
            .select()
            .from(modifierRecipes)
            .where(inArray(modifierRecipes.modifierId, allModifierIds))
        : [],
    ]);
    const modLinkedRecipeIds = [...new Set(modRecipeLinks.map((l) => l.recipeId))];
    const [modLinkedBom, modLinkedChildren] = await Promise.all([
      modLinkedRecipeIds.length > 0
        ? db
            .select()
            .from(recipeIngredients)
            .where(inArray(recipeIngredients.recipeId, modLinkedRecipeIds))
        : [],
      modLinkedRecipeIds.length > 0
        ? db
            .select()
            .from(recipeChildRecipes)
            .where(inArray(recipeChildRecipes.parentRecipeId, modLinkedRecipeIds))
        : [],
    ]);
    const modChildIds = [...new Set(modLinkedChildren.map((c) => c.childRecipeId))];
    const modChildBom =
      modChildIds.length > 0
        ? await db
            .select()
            .from(recipeIngredients)
            .where(inArray(recipeIngredients.recipeId, modChildIds))
        : [];
    const involvedIngredientIds = [
      ...new Set([
        ...modIngLinks.map((l) => l.ingredientId),
        ...modLinkedBom.map((r) => r.ingredientId),
        ...modChildBom.map((r) => r.ingredientId),
      ]),
    ];
    const branchInventory =
      currentBranchId && involvedIngredientIds.length > 0
        ? await db
            .select()
            .from(inventory)
            .where(
              and(
                eq(inventory.branchId, currentBranchId),
                inArray(inventory.ingredientId, involvedIngredientIds),
              ),
            )
        : [];
    const invByIngredient = new Map(branchInventory.map((i) => [i.ingredientId, i.quantity]));

    // Available servings = min over the option's BOM ingredients of
    // (stock on hand / quantity needed per order). null for text options.
    const optionAvailableStock = (modId: string): number | null => {
      const ingLink = modIngLinks.find((l) => l.modifierId === modId);
      const recipeLink = modRecipeLinks.find((l) => l.modifierId === modId);
      if (ingLink) {
        const qty = ingLink.quantity;
        if (qty <= 0) return null;
        return (invByIngredient.get(ingLink.ingredientId) ?? 0) / qty;
      }
      if (recipeLink) {
        const consumption = new Map<string, number>();
        const bump = (ingredientId: string, qty: number) =>
          consumption.set(ingredientId, (consumption.get(ingredientId) ?? 0) + qty);
        for (const r of modLinkedBom.filter((b) => b.recipeId === recipeLink.recipeId)) {
          bump(r.ingredientId, r.quantity * recipeLink.quantity);
        }
        for (const c of modLinkedChildren.filter((c) => c.parentRecipeId === recipeLink.recipeId)) {
          for (const cb of modChildBom.filter((b) => b.recipeId === c.childRecipeId)) {
            bump(cb.ingredientId, cb.quantity * c.quantity * recipeLink.quantity);
          }
        }
        let min = Infinity;
        for (const [ingredientId, qty] of consumption) {
          if (qty <= 0) continue;
          min = Math.min(min, (invByIngredient.get(ingredientId) ?? 0) / qty);
        }
        return Number.isFinite(min) ? min : null;
      }
      return null;
    };

    return result
      .filter((r) => {
        // All filters are independent AND-clauses — an early `return` here
        // would make one filter (e.g. brand) silently disable the others
        // (category, search), so filtering by Omoiyari froze the category
        // tabs in place.
        if (data.brandId) {
          const rb = brandLinks.filter((b) => b.recipeId === r.id);
          if (!rb.some((b) => b.brandId === data.brandId)) return false;
        }
        // Category filtering runs on the categories table FK (recipes.category_id)
        // — not the legacy enum — so non-enum categories like "Jatah Makan Staff"
        // filter correctly.
        if (data.categoryId && r.categoryId !== data.categoryId) return false;
        if (data.search) {
          const q = data.search.toLowerCase();
          return r.name.toLowerCase().includes(q) || r.code.toLowerCase().includes(q);
        }
        return true;
      })
      .map((r) => ({
        ...r,
        // SAFETY: r is recipe row with alias selected above
        name: (r as { alias?: string | null; name: string }).alias ?? r.name,
        brands: brandLinks
          .filter((b) => b.recipeId === r.id)
          .map((b) => ({ id: b.brandId, name: b.brandName })),
        modifierGroups: modGroupLinks
          .filter((m) => m.recipeId === r.id)
          .map((g) => ({
            ...g,
            modifiers: allModifiers
              .filter((m) => m.modifierGroupId === g.modifierGroupId)
              .map((m) => ({
                id: m.id,
                name: m.alias ?? m.name,
                price: m.price,
                isExclusion: m.isExclusion,
                excludedIngredientId: m.isExclusion
                  ? (allExclusions.find((e) => e.modifierId === m.id)?.ingredientId ?? null)
                  : null,
                availableStock: optionAvailableStock(m.id),
              })),
          })),
        ingredientIds: (() => {
          // Collect ingredients: parent recipe + child recipes (for bundles)
          const recipeIdsForStock = [r.id];
          for (const cl of childLinks.filter((c) => c.parentRecipeId === r.id)) {
            recipeIdsForStock.push(cl.childRecipeId);
          }
          // Aggregate quantities by ingredientId across all relevant recipes
          const agg = new Map<string, number>();
          for (const ri of allRecipeIngredients.filter((rri) =>
            recipeIdsForStock.includes(rri.recipeId),
          )) {
            agg.set(ri.ingredientId, (agg.get(ri.ingredientId) ?? 0) + ri.quantity);
          }
          // Double all quantities for BOGO items
          const factor = r.isBOGO ? 2 : 1;
          return [...agg.entries()].map(([ingredientId, quantity]) => ({
            ingredientId,
            quantity: quantity * factor,
          }));
        })(),
        isBundle: childLinks.some((c) => c.parentRecipeId === r.id),
        childRecipes: childLinks
          .filter((c) => c.parentRecipeId === r.id)
          .map((c) => ({ recipeId: c.childRecipeId, quantity: c.quantity })),
      }));
  });

// Returns the user currently holding an open shift (the session row with no
// loggedOutAt), or null. The holder is the last staff member to open or take
// over the shift.
async function findCurrentHolder(shiftId: string) {
  const [session] = await db
    .select({
      userId: shiftSessions.userId,
      name: users.name,
    })
    .from(shiftSessions)
    .innerJoin(users, eq(users.id, shiftSessions.userId))
    .where(and(eq(shiftSessions.shiftId, shiftId), isNull(shiftSessions.loggedOutAt)))
    .orderBy(desc(shiftSessions.loggedInAt), desc(shiftSessions.createdAt))
    .limit(1);
  return session ?? null;
}

export const getShiftStatus = createServerFn({ method: "GET" })
  .validator((data: { branchId: string; userId: string }) => data)
  .handler(async ({ data }) => {
    await requireAuth();

    const [openShift] = await db
      .select()
      .from(shifts)
      .where(and(eq(shifts.branchId, data.branchId), eq(shifts.status, "Open")))
      .orderBy(shifts.startTime)
      .limit(1);

    if (!openShift) return null;

    const holder = await findCurrentHolder(openShift.id);

    // Cash sales so far this shift (non-voided) — the close-shift modal uses
    // this to preview the expected drawer total before the cashier counts.
    const [cashAgg] = await db
      .select({ total: sql<number>`coalesce(sum(${orders.totalAmount}), 0)` })
      .from(orders)
      .where(
        and(
          eq(orders.shiftId, openShift.id),
          eq(orders.paymentMethod, "Cash"),
          ne(orders.status, "Void"),
        ),
      );
    const cashSalesSoFar = Number(cashAgg?.total ?? 0);

    return {
      ...openShift,
      holderUserId: holder?.userId ?? null,
      holderName: holder?.name ?? null,
      cashSalesSoFar,
      expectedCash: openShift.cashFloat + cashSalesSoFar,
    };
  });

// User-parameterized core (ADR-0015). Mirrors the wrapper's auth (no role
// guard — any authenticated staff may open a shift).
export async function openShiftCore(
  user: AppUser,
  data: { branchId: string; userId: string; cashFloat: number },
) {
  const [branch] = await db
    .select({ name: branches.name })
    .from(branches)
    .where(eq(branches.id, data.branchId))
    .limit(1);

  const now = new Date();
  const shift = await db.transaction(async (tx) => {
    // One open shift per branch. Locking the branch row serializes concurrent
    // opens on the same branch, so two tabs cannot both pass the check below
    // and create two open shifts — the POS would then attribute every order to
    // whichever row getShiftStatus happened to return first.
    await tx
      .select({ id: branches.id })
      .from(branches)
      .where(eq(branches.id, data.branchId))
      .for("update");

    const [alreadyOpen] = await tx
      .select({ id: shifts.id })
      .from(shifts)
      .where(and(eq(shifts.branchId, data.branchId), eq(shifts.status, "Open")))
      .limit(1);
    if (alreadyOpen) throw new Error("Shift sudah dibuka di cabang ini");

    const [createdShift] = await tx
      .insert(shifts)
      .values({
        branchId: data.branchId,
        userId: data.userId,
        startTime: now,
        cashFloat: data.cashFloat,
        status: "Open",
      })
      .returning();

    await tx.insert(shiftSessions).values({
      shiftId: createdShift.id,
      branchId: data.branchId,
      userId: data.userId,
      action: "open",
      loggedInAt: now,
    });

    return createdShift;
  });

  await logSystemAction(
    user,
    "Open Shift",
    `Shift dibuka di cabang "${branch?.name ?? data.branchId}" oleh ${user.name}`,
  );
  await logAudit(user, "shifts", shift.id, "CREATE", undefined, shift);

  return {
    ...shift,
    holderUserId: data.userId,
    holderName: user.name,
  };
}

export const openShift = createServerFn({ method: "POST" })
  .validator((data: { branchId: string; userId: string; cashFloat: number }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return openShiftCore(user, data);
  });

// Lets a staff member on the same branch claim an open shift from its current
// holder. Closes the previous holder's session and opens a new one for the
// taker, and updates shifts.userId so order/attribution views reflect the new
// holder.
// User-parameterized core (ADR-0015). Mirrors the wrapper's auth; the inline
// same-branch guard stays as-is.
export async function takeOverShiftCore(
  user: AppUser,
  data: { branchId: string; userId: string; shiftId: string },
) {
  // Only staff on the same branch may take over.
  if (user.id !== data.userId || (user.branchId && user.branchId !== data.branchId)) {
    throw new Error("Hanya staff dari cabang shift yang dapat mengambil alih shift");
  }

  const [shift] = await db
    .select()
    .from(shifts)
    .where(and(eq(shifts.id, data.shiftId), eq(shifts.branchId, data.branchId)))
    .limit(1);
  if (!shift) throw new Error("Shift tidak ditemukan di cabang ini");
  if (!shiftEventAllowed(shift.status, "take-over")) throw new Error("Shift sudah ditutup");
  if (shift.userId === data.userId) {
    throw new Error("Kamu sudah memegang shift ini");
  }

  const now = new Date();
  const updatedShift = await db.transaction(async (tx) => {
    // Claim the open shift before touching sessions: if it was closed between
    // the check above and this transaction, no session is opened for it.
    const [updated] = await tx
      .update(shifts)
      .set({ userId: data.userId })
      .where(and(eq(shifts.id, data.shiftId), eq(shifts.status, "Open")))
      .returning();
    if (!updated) throw new Error("Shift sudah ditutup");

    await tx
      .update(shiftSessions)
      .set({ loggedOutAt: now })
      .where(and(eq(shiftSessions.shiftId, data.shiftId), isNull(shiftSessions.loggedOutAt)));

    await tx.insert(shiftSessions).values({
      shiftId: data.shiftId,
      branchId: data.branchId,
      userId: data.userId,
      action: "take_over",
      loggedInAt: now,
    });

    return updated;
  });

  const [branch] = await db
    .select({ name: branches.name })
    .from(branches)
    .where(eq(branches.id, data.branchId))
    .limit(1);

  await logSystemAction(
    user,
    "Take Over Shift",
    `Shift di cabang "${branch?.name ?? data.branchId}" diambil alih oleh ${user.name}`,
  );
  await logAudit(user, "shifts", data.shiftId, "UPDATE", shift, updatedShift);

  return {
    ...updatedShift,
    holderUserId: data.userId,
    holderName: user.name,
  };
}

export const takeOverShift = createServerFn({ method: "POST" })
  .validator((data: { branchId: string; userId: string; shiftId: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return takeOverShiftCore(user, data);
  });

// User-parameterized core (ADR-0015). Mirrors the wrapper's auth.
export async function closeShiftCore(
  user: AppUser,
  data: { shiftId: string; actualCash: number; notes?: string },
) {
  const [oldShift] = await db.select().from(shifts).where(eq(shifts.id, data.shiftId)).limit(1);

  if (!oldShift) throw new Error("Shift tidak ditemukan");
  // Closing is Open → Closed only. Without this a second close would overwrite
  // the first close's actualCash/expectedCash and re-stamp the session log.
  if (!shiftEventAllowed(oldShift.status, "close")) {
    throw new Error("Shift tidak ditemukan atau sudah ditutup");
  }

  const now = new Date();
  const shift = await db.transaction(async (tx) => {
    // Expected cash in drawer = opening float + cash sales this shift
    // (non-voided orders paid with method "Cash"). Computed in the same tx as
    // the close so a concurrent order can't land between them.
    const [cashAgg] = await tx
      .select({ total: sql<number>`coalesce(sum(${orders.totalAmount}), 0)` })
      .from(orders)
      .where(
        and(
          eq(orders.shiftId, data.shiftId),
          eq(orders.paymentMethod, "Cash"),
          ne(orders.status, "Void"),
        ),
      );
    const expectedCash = (oldShift?.cashFloat ?? 0) + Number(cashAgg?.total ?? 0);

    const [closed] = await tx
      .update(shifts)
      .set({
        endTime: now,
        actualCash: data.actualCash,
        expectedCash,
        status: "Closed",
        notes: data.notes,
      })
      // Conditional claim: a concurrent close that read the same Open row is
      // refused here instead of writing a second close over this one.
      .where(and(eq(shifts.id, data.shiftId), eq(shifts.status, "Open")))
      .returning();

    if (!closed) throw new Error("Shift tidak ditemukan atau sudah ditutup");

    await tx
      .update(shiftSessions)
      .set({ loggedOutAt: now })
      .where(and(eq(shiftSessions.shiftId, data.shiftId), isNull(shiftSessions.loggedOutAt)));
    return closed;
  });

  const [branch] = await db
    .select({ name: branches.name })
    .from(branches)
    .where(eq(branches.id, shift.branchId))
    .limit(1);

  await logSystemAction(
    user,
    "Close Shift",
    `Shift ditutup di cabang "${branch?.name ?? shift.branchId}" oleh ${user.name}`,
  );
  await logAudit(user, "shifts", data.shiftId, "UPDATE", oldShift, shift);

  return shift;
}

export const closeShift = createServerFn({ method: "POST" })
  .validator((data: { shiftId: string; actualCash: number; notes?: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return closeShiftCore(user, data);
  });

// Mid-shift cash adjustment (cash drop from drawer or added change fund).
// Every adjustment writes a shiftEdits audit row with the old/new amounts so
// the expected-cash math at close stays auditable. Only the current shift
// holder may adjust; the shift must still be open.
export async function adjustCashFloatCore(
  user: AppUser,
  data: { shiftId: string; amountDelta: number; reason?: string },
) {
  const [shift] = await db
    .select()
    .from(shifts)
    .where(and(eq(shifts.id, data.shiftId), eq(shifts.status, "Open")))
    .limit(1);
  if (!shift) throw new Error("Shift tidak ditemukan atau sudah ditutup");
  if (data.amountDelta === 0) throw new Error("Penyesuaian kas tidak boleh nol");

  const oldFloat = shift.cashFloat;
  const newFloat = oldFloat + data.amountDelta;
  // Drawer can't go negative — a cash drop larger than what's in it is a
  // data error, not a ledger entry.
  if (newFloat < 0) throw new Error("Uang kas tidak boleh menjadi negatif");

  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(shifts)
      .set({ cashFloat: newFloat })
      .where(and(eq(shifts.id, data.shiftId), eq(shifts.status, "Open")))
      .returning();
    if (!row) throw new Error("Shift tidak ditemukan atau sudah ditutup");

    await tx.insert(shiftEdits).values({
      shiftId: data.shiftId,
      fieldName: "cashFloat",
      oldValue: String(oldFloat),
      newValue: String(newFloat),
      editedBy: user.id,
    });
    return row;
  });

  await logSystemAction(
    user,
    "Adjust Cash Float",
    `Uang kas shift di ${data.shiftId} disesuaikan ${data.amountDelta > 0 ? "+" : ""}${data.amountDelta} (${oldFloat} → ${newFloat})${data.reason ? ` — ${data.reason}` : ""}`,
  );
  await logAudit(
    user,
    "shifts",
    data.shiftId,
    "UPDATE",
    { cashFloat: oldFloat },
    {
      cashFloat: newFloat,
    },
  );

  return updated;
}

export const adjustCashFloat = createServerFn({ method: "POST" })
  .validator((data: { shiftId: string; amountDelta: number; reason?: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return adjustCashFloatCore(user, data);
  });

// Admin view: shift session history — who held each shift and when they logged
// in/out. The current holder of an open shift is the row with loggedOutAt null.
export const getShiftSessions = createServerFn({ method: "GET" })
  .validator(
    (data: {
      branchId?: string;
      dateFrom?: string;
      dateTo?: string;
      page?: number;
      limit?: number;
    }) => data,
  )
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "branch_admin", "area_manager");

    const conditions = [];
    // Soft-deleted sessions never appear in the history list (tombstone).
    conditions.push(isNull(shiftSessions.deletedAt));
    if (user.role === "branch_admin") {
      // Branch admins only ever see their own branch.
      if (!user.branchId) return [];
      conditions.push(eq(shiftSessions.branchId, user.branchId));
    } else if (user.role === "area_manager") {
      // Area managers see the branches they are assigned to. A requested
      // branchId outside that set is ignored rather than honored.
      const assigned = await db
        .select({ branchId: areaManagerBranches.branchId })
        .from(areaManagerBranches)
        .where(eq(areaManagerBranches.userId, user.id));
      const assignedBranchIds = assigned.map((a) => a.branchId);
      if (assignedBranchIds.length === 0) return [];
      if (data.branchId && assignedBranchIds.includes(data.branchId)) {
        conditions.push(eq(shiftSessions.branchId, data.branchId));
      } else {
        conditions.push(inArray(shiftSessions.branchId, assignedBranchIds));
      }
    } else if (data.branchId) {
      // Super admin may filter to any branch.
      conditions.push(eq(shiftSessions.branchId, data.branchId));
    }
    // Date range (Jakarta local dates): shiftSessions.loggedInAt is a NAIVE
    // timestamp storing UTC wall-clock time (see schema.ts), so convert
    // UTC -> WIB before comparing to the UI's YYYY-MM-DD strings — comparing
    // against JS Date boundaries aligns to UTC days and shifts the window by
    // 7 hours (and lte vs a midnight Date would drop the whole to-day).
    if (data.dateFrom)
      conditions.push(
        sql`DATE((${shiftSessions.loggedInAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${data.dateFrom}`,
      );
    if (data.dateTo)
      conditions.push(
        sql`DATE((${shiftSessions.loggedInAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${data.dateTo}`,
      );

    const result = await db
      .select({
        id: shiftSessions.id,
        shiftId: shiftSessions.shiftId,
        branchId: shiftSessions.branchId,
        branchCode: branches.code,
        branchName: branches.name,
        userId: shiftSessions.userId,
        userName: users.name,
        action: shiftSessions.action,
        loggedInAt: shiftSessions.loggedInAt,
        loggedOutAt: shiftSessions.loggedOutAt,
        shiftStatus: shifts.status,
        shiftStartTime: shifts.startTime,
        shiftEndTime: shifts.endTime,
        shiftCashFloat: shifts.cashFloat,
        shiftActualCash: shifts.actualCash,
        shiftExpectedCash: shifts.expectedCash,
        // Net cash movement through the drawer during the shift: non-void
        // Cash-method orders (always in) plus mid-shift float adjustments
        // (adds in, drops out) from the shiftEdits audit rows.
        shiftCashSales: sql<number>`(
          SELECT COALESCE(SUM(o.total_amount), 0)
          FROM orders o
          WHERE o.shift_id = ${shifts.id}
            AND o.payment_method = 'Cash'
            AND o.status <> 'Void'
        ) + COALESCE((
          SELECT SUM(se.new_value::bigint - se.old_value::bigint)
          FROM shift_edits se
          WHERE se.shift_id = ${shifts.id}
            AND se.field_name = 'cashFloat'
        ), 0)`,
      })
      .from(shiftSessions)
      .innerJoin(branches, eq(branches.id, shiftSessions.branchId))
      .innerJoin(users, eq(users.id, shiftSessions.userId))
      .innerJoin(shifts, eq(shifts.id, shiftSessions.shiftId))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(shiftSessions.loggedInAt))
      .limit(data.limit ?? 50)
      .offset((data.page ?? 0) * (data.limit ?? 50));

    return result.map((r) => ({ ...r, shiftCashSales: Number(r.shiftCashSales) }));
  });

const orderItemInput = z.object({
  recipeId: z.string().uuid(),
  brandId: z.string().uuid().optional(),
  quantity: z.number().int().min(1),
  price: z.number().int().min(0),
  selectedModifiers: z
    .array(
      z.object({
        groupId: z.string().uuid(),
        modifierId: z.string().uuid(),
        price: z.number().int().min(0),
        isExclusion: z.boolean().optional(),
      }),
    )
    .optional(),
  notes: z.string().optional(),
});

export interface CreateOrderInput {
  branchId: string;
  channel: (typeof ORDER_CHANNEL_VALUES)[number];
  /** Mandatory for Dine-in; ignored (stored as null) for other channels. */
  customerName?: string;
  orderCode?: string;
  items: z.infer<typeof orderItemInput>[];
  voucherCode?: string;
  voucherDiscount?: number;
  taxAmount?: number;
  paymentMethod?: string;
  shiftId?: string;
  notes?: string;
  /**
   * Set only after the cashier has seen the duplicate warning and chosen to
   * save anyway. It unlocks `same-identity` matches — never `same-code`, which
   * stays refused so the platform order cannot be recorded twice.
   */
  confirmDuplicate?: boolean;
}

/** Payload for the pre-submit duplicate check (mirrors the order being built). */
export interface DuplicateOrderCheckInput {
  branchId: string;
  channel: (typeof ORDER_CHANNEL_VALUES)[number];
  orderCode?: string;
  customerName?: string;
  totalAmount: number;
  items: z.infer<typeof orderItemInput>[];
}

/**
 * Thrown when the order being written matches an existing one (ADR 0032).
 * The POS checks first and shows a popup; this is the authoritative re-check
 * for direct API calls and races between two cashiers.
 */
export class DuplicateOrderError extends Error {
  readonly matches: DuplicateOrderMatch[];
  readonly blocking: boolean;
  constructor(matches: DuplicateOrderMatch[]) {
    const blocking = hasBlockingDuplicate(matches);
    const first = matches[0];
    const label = first ? `#${first.order.id.slice(0, 8).toUpperCase()}` : "sebelumnya";
    const time = first
      ? first.order.createdAt.toLocaleString("id-ID", {
          timeZone: "Asia/Jakarta",
          day: "2-digit",
          month: "short",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })
      : "";
    const by = first?.order.createdByName ? ` oleh ${first.order.createdByName}` : "";
    super(
      blocking
        ? `Kode order ${first?.order.orderCode ?? ""} sudah tercatat pada pesanan ${label} (${time} WIB${by}). Pesanan tidak disimpan — periksa Riwayat Pesanan.`
        : `Pesanan ini kemungkinan duplikat dari ${label} (${time} WIB${by}, Rp${(first?.order.totalAmount ?? 0).toLocaleString("id-ID")}). Simpan hanya jika pesanan memang terpisah.`,
    );
    this.name = "DuplicateOrderError";
    this.matches = matches;
    this.blocking = blocking;
  }
}

function assertPosBranchAccess(user: AppUser, branchId: string) {
  if (user.role === "super_admin" || user.role === "admin_pusat") return;
  if (user.role === "branch_admin" && user.branchId === branchId) return;
  if (user.role === "area_manager" && (user.assignedBranches ?? []).includes(branchId)) return;
  throw new Error("Forbidden: you do not have access to this branch");
}

function linesFromItems(items: z.infer<typeof orderItemInput>[]): DuplicateOrderLine[] {
  return items.map(function (item) {
    return {
      recipeId: item.recipeId,
      quantity: item.quantity,
      price: item.price,
      modifierIds: (item.selectedModifiers ?? []).map(function (mod) {
        return mod.modifierId;
      }),
      notes: item.notes,
    };
  });
}

/**
 * Load possible duplicates for an order at one branch.
 *
 * Two disjoint sets are fetched in one pass: orders from the recent window
 * (same-identity candidates) and, when a Kode Order was typed, every non-void
 * order carrying that code **on the same Jakarta day** (same-code candidates).
 * Grab/Shopee restart their code sequence daily, so yesterday's "642" is a
 * different order and must not block today's input. Item lines are loaded for
 * those orders only, so the query stays bounded.
 */
async function loadDuplicateOrderCandidates(
  input: DuplicateOrderCheckInput,
  now: Date,
): Promise<DuplicateOrderCandidate[]> {
  const normalizedCode = normalizeOrderCode(input.orderCode);
  const since = new Date(now.getTime() - DUPLICATE_ORDER_WINDOW_MINUTES * 60 * 1000);
  // Same-identity matching requires an equal total, so only recent orders at
  // that total can be candidates. The code arm looks at today's rows only.
  const recentSameTotal = and(
    gte(orders.createdAt, since),
    eq(orders.totalAmount, input.totalAmount),
  );
  const matchingCodeToday = and(
    sql`lower(btrim(${orders.orderCode})) = ${normalizedCode}`,
    sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') = ${toDateInputValue(now)}`,
  );
  const recentOrMatchingCode = normalizedCode
    ? or(matchingCodeToday, recentSameTotal)
    : recentSameTotal;

  const orderRows = await db
    .select({
      id: orders.id,
      channel: orders.channel,
      orderCode: orders.orderCode,
      customerName: orders.customerName,
      totalAmount: orders.totalAmount,
      status: orders.status,
      createdAt: orders.createdAt,
    })
    .from(orders)
    .where(
      and(
        eq(orders.branchId, input.branchId),
        eq(orders.channel, input.channel),
        isNull(orders.deletedAt),
        ne(orders.status, "Void"),
        recentOrMatchingCode,
      ),
    );

  if (orderRows.length === 0) return [];

  const orderIds = orderRows.map(function (row) {
    return row.id;
  });
  // "By whom" comes from the CREATE audit row — orders have no creator column,
  // and the audit trail is the record of who wrote each row (ADR 0032).
  const [itemRows, creatorRows] = await Promise.all([
    db
      .select({
        id: orderItems.id,
        orderId: orderItems.orderId,
        recipeId: orderItems.recipeId,
        recipeName: recipes.name,
        quantity: orderItems.quantity,
        price: orderItems.price,
        notes: orderItems.notes,
      })
      .from(orderItems)
      .leftJoin(recipes, eq(recipes.id, orderItems.recipeId))
      .where(inArray(orderItems.orderId, orderIds)),
    db
      .select({ recordId: auditLogs.recordId, name: users.name })
      .from(auditLogs)
      .innerJoin(users, eq(users.id, auditLogs.userId))
      .where(
        and(
          eq(auditLogs.tableName, "orders"),
          eq(auditLogs.action, "CREATE"),
          inArray(auditLogs.recordId, orderIds),
        ),
      ),
  ]);
  const creatorByOrder = new Map<string, string>();
  for (const row of creatorRows) {
    if (!creatorByOrder.has(row.recordId)) creatorByOrder.set(row.recordId, row.name);
  }

  const modifierRows =
    itemRows.length > 0
      ? await db
          .select({
            orderItemId: orderItemModifiers.orderItemId,
            modifierId: orderItemModifiers.modifierId,
          })
          .from(orderItemModifiers)
          .where(
            inArray(
              orderItemModifiers.orderItemId,
              itemRows.map(function (item) {
                return item.id;
              }),
            ),
          )
      : [];

  const modifiersByItem = new Map<string, string[]>();
  for (const modifier of modifierRows) {
    const list = modifiersByItem.get(modifier.orderItemId) ?? [];
    list.push(modifier.modifierId);
    modifiersByItem.set(modifier.orderItemId, list);
  }

  const linesByOrder = new Map<string, DuplicateOrderLine[]>();
  for (const item of itemRows) {
    const lines = linesByOrder.get(item.orderId) ?? [];
    lines.push({
      recipeId: item.recipeId,
      recipeName: item.recipeName,
      quantity: item.quantity,
      price: item.price,
      modifierIds: modifiersByItem.get(item.id) ?? [],
      notes: item.notes,
    });
    linesByOrder.set(item.orderId, lines);
  }

  return orderRows.map(function (row) {
    return {
      ...row,
      createdByName: creatorByOrder.get(row.id) ?? null,
      lines: linesByOrder.get(row.id) ?? [],
    };
  });
}

/** Shared by the pre-submit popup and the create-order re-check. */
async function resolveDuplicateOrderMatches(
  input: DuplicateOrderCheckInput,
  now: Date = new Date(),
): Promise<DuplicateOrderMatch[]> {
  const candidates = await loadDuplicateOrderCandidates(input, now);
  return findDuplicateOrderMatches(
    {
      channel: input.channel,
      orderCode: input.orderCode,
      customerName: input.customerName,
      totalAmount: input.totalAmount,
      lines: linesFromItems(input.items),
    },
    candidates,
    now,
  );
}

/**
 * Pre-submit duplicate check used by the POS popup. Returns the matching
 * orders so the cashier can identify the copy before deciding.
 */
export const checkDuplicateOrders = createServerFn({ method: "GET" })
  .validator((data: DuplicateOrderCheckInput) => ({
    ...data,
    channel: z.enum(ORDER_CHANNEL_VALUES).parse(data.channel),
    totalAmount: z.number().int().min(0).parse(data.totalAmount),
    items: z.array(orderItemInput).parse(data.items),
  }))
  .handler(async ({ data }) => {
    const user = await requireAuth();
    assertPosBranchAccess(user, data.branchId);
    const matches = await resolveDuplicateOrderMatches(data);
    return { blocking: hasBlockingDuplicate(matches), matches };
  });

/**
 * Thrown by `createOrderCore` when the order would push any branch ingredient
 * (main BOM, bundle children, or add-on modifiers) below zero. `lines` carries
 * the per-ingredient reason, newline-joined for the UI error box.
 */
export class OrderInsufficientStockError extends Error {
  readonly lines: string[];
  constructor(lines: string[]) {
    super(
      `Stok tidak mencukupi, transaksi tidak dapat diproses:\n${lines.map((l) => `• ${l}`).join("\n")}`,
    );
    this.name = "OrderInsufficientStockError";
    this.lines = lines;
  }
}

// User-parameterized core (ADR-0015). Mirrors the wrapper's auth. Validates
// stock (HARD block — any ingredient going below zero refuses the order; this
// covers the main BOM, bundle children, and add-on modifiers because the
// resolver nets them into one per-ingredient list), then creates the order,
// deducts inventory with FOR UPDATE row locks, and writes Kartu Stok. Blocked
// attempts still raise Stok Minus notifications so the Area Manager knows
// stock is short.
export async function createOrderCore(user: AppUser, data: CreateOrderInput) {
  // Dine-in requires the customer name (client also enforces this — the server
  // check is the authoritative gate against direct API calls).
  if (data.channel === "Dine-in" && !(data.customerName ?? "").trim()) {
    throw new Error("Nama pelanggan wajib diisi untuk pesanan Cash");
  }

  // Totals are needed before the duplicate guard so the guard can compare the
  // order about to be written against stored rows without resolving stock.
  const voucherDiscount = data.voucherDiscount ?? 0;
  const taxAmount = data.taxAmount ?? 0;
  const subtotal = data.items.reduce(function (sum, item) {
    return sum + item.price * item.quantity;
  }, 0);
  const totalAmount = subtotal - voucherDiscount + taxAmount;

  // ADR 0032 — duplicate order guard. A same-code match is always refused; a
  // same-identity match is refused unless the cashier confirmed the popup. This
  // re-check is authoritative (the popup is advisory and can be raced).
  const duplicateMatches = await resolveDuplicateOrderMatches({
    branchId: data.branchId,
    channel: data.channel,
    orderCode: data.orderCode,
    customerName: data.customerName,
    totalAmount,
    items: data.items,
  });
  if (
    duplicateMatches.length > 0 &&
    (hasBlockingDuplicate(duplicateMatches) || !data.confirmDuplicate)
  ) {
    throw new DuplicateOrderError(duplicateMatches);
  }

  const [branchInfo] = await db
    .select({ name: branches.name })
    .from(branches)
    .where(eq(branches.id, data.branchId))
    .limit(1);
  const branchName = branchInfo?.name ?? data.branchId;

  // ─── Resolve ingredients ONCE per item (batched, includes cost) ───
  const resolvedPerItem = await Promise.all(
    data.items.map((item) =>
      resolveNewItemIngredients(item.recipeId, item.quantity, item.selectedModifiers, {
        includeCost: true,
      }),
    ),
  );
  // Per-modifier frozen cost for the audit columns. Signed (add-on +, exclusion
  // -) and per ordered unit, matching `order_item_modifiers` semantics.
  const modifierCostsPerItem = await Promise.all(
    data.items.map((item) =>
      resolveModifierCosts(item.recipeId, item.quantity, item.selectedModifiers ?? [], {
        includeCost: true,
      }),
    ),
  );

  // ─── Stock check + COGS calculation (read-only) ───
  // Net consumption is aggregated per ingredient ACROSS items before being
  // compared to stock: an exclusion may offset a main-item deduction, so a
  // per-item check would false-positive. Netted signed quantities (exclusions
  // produce negatives) also feed the ledger/restore path below.
  const netConsumption = new Map<string, { name: string; qty: number }>();
  const negativeStockAlerts: { ingredientName: string; shortfall: number; branchName: string }[] =
    [];
  let totalCogs = 0;
  const itemCogsList: number[] = [];

  for (let i = 0; i < data.items.length; i++) {
    const resolved = resolvedPerItem[i];

    const itemCogs = resolved.ingredients.reduce((sum, ing) => sum + (ing.cost ?? 0), 0);
    itemCogsList.push(itemCogs);
    totalCogs += itemCogs;

    for (const ing of resolved.ingredients) {
      const agg = netConsumption.get(ing.ingredientId) ?? {
        name: ing.ingredientName,
        qty: 0,
      };
      agg.qty += ing.quantity;
      netConsumption.set(ing.ingredientId, agg);
    }
  }

  // Compare net consumption to branch stock (read-only, pre-lock read; the
  // authoritative check re-runs under FOR UPDATE inside the transaction).
  const involvedIngredientIds = [...netConsumption.keys()];
  const branchStockRows =
    involvedIngredientIds.length > 0
      ? await db
          .select({
            ingredientId: inventory.ingredientId,
            quantity: inventory.quantity,
          })
          .from(inventory)
          .where(
            and(
              eq(inventory.branchId, data.branchId),
              inArray(inventory.ingredientId, involvedIngredientIds),
            ),
          )
      : [];
  const stockByIngredient = new Map(branchStockRows.map((r) => [r.ingredientId, r.quantity]));

  const insufficientLines: string[] = [];
  for (const [ingredientId, agg] of netConsumption) {
    if (agg.qty <= 0) continue; // net restore (exclusions dominate) — never blocks
    const currentQty = stockByIngredient.get(ingredientId) ?? 0;
    if (currentQty < agg.qty) {
      const shortfall = agg.qty - currentQty;
      insufficientLines.push(
        `${agg.name}: butuh ${agg.qty}, tersedia ${currentQty} (kurang ${shortfall}) di ${branchName}`,
      );
      negativeStockAlerts.push({
        ingredientName: agg.name,
        shortfall,
        branchName,
      });
    }
  }

  // HARD BLOCK (user-approved policy change): the order is refused before any
  // write when the main items OR add-ons would push stock below zero.
  if (insufficientLines.length > 0) {
    const ams = await db
      .select({ userId: areaManagerBranches.userId })
      .from(areaManagerBranches)
      .where(eq(areaManagerBranches.branchId, data.branchId));

    for (const alert of negativeStockAlerts) {
      for (const am of ams) {
        await db.insert(systemNotifications).values({
          userId: am.userId,
          title: "Stok Minus",
          message: `${alert.ingredientName}: butuh ${alert.shortfall} lebih dari stok di ${alert.branchName}. Transaksi ditolak (stok akan minus).`,
          type: "alert",
        });
      }
    }

    throw new OrderInsufficientStockError(insufficientLines);
  }

  const [fee] = await db
    .select()
    .from(platformFees)
    .where(eq(platformFees.channel, data.channel))
    .limit(1);
  const mdrFee = fee ? Math.round((subtotal * fee.feePercentage) / 100) + fee.fixedFee : 0;
  const netSales = totalAmount - mdrFee;

  // ─── All writes inside a single transaction ───
  const order = await db.transaction(async (tx) => {
    // Create order
    const [newOrder] = await tx
      .insert(orders)
      .values({
        branchId: data.branchId,
        channel: data.channel,
        subtotal,
        taxAmount,
        totalAmount,
        totalCogs,
        mdrFee,
        netSales,
        orderCode: data.orderCode,
        customerName: data.customerName,
        paymentMethod: data.paymentMethod,
        voucherCode: data.voucherCode,
        voucherDiscount,
        notes: data.notes,
        shiftId: data.shiftId,
      })
      .returning();

    // Create order items, modifiers, exclusions
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      const itemCogs = itemCogsList[i];
      const resolved = resolvedPerItem[i];

      const [orderItem] = await tx
        .insert(orderItems)
        .values({
          orderId: newOrder.id,
          recipeId: item.recipeId,
          brandId: item.brandId || undefined,
          quantity: item.quantity,
          price: item.price,
          cogsAtTransaction:
            item.quantity > 0 ? Math.max(0, Math.round(itemCogs / item.quantity)) : 0,
          notes: item.notes,
        })
        .returning();

      if (item.selectedModifiers?.length) {
        const modifierCosts = modifierCostsPerItem[i];
        for (const mod of item.selectedModifiers) {
          await tx.insert(orderItemModifiers).values({
            orderItemId: orderItem.id,
            modifierGroupId: mod.groupId,
            modifierId: mod.modifierId,
            cogsAtTransaction: modifierCosts.get(mod.modifierId) ?? 0,
            priceAtTransaction: mod.price ?? 0,
          });
        }
      }

      for (const ex of resolved.exclusionRecords) {
        await tx.insert(orderItemExclusions).values({
          orderItemId: orderItem.id,
          ingredientId: ex.ingredientId,
          quantity: ex.quantity,
        });
      }

      // ADR 0020: freeze this item's consumption so every later void/restore
      // replays it exactly, instead of re-resolving a recipe that may have
      // been edited since (which silently restored less than was deducted).
      const snapshotRows = resolved.ingredients
        .filter((ing) => ing.quantity !== 0)
        .map((ing) => ({
          orderItemId: orderItem.id,
          ingredientId: ing.ingredientId,
          quantity: ing.quantity,
          // ADR 0031: freeze the rupiah cost too, so the HPP breakdown never
          // has to re-price this line at today's average cost.
          costAtTransaction: ing.cost ?? null,
        }));
      if (snapshotRows.length > 0) {
        await tx.insert(orderItemIngredients).values(snapshotRows);
      }
    }

    // Deduct inventory (with FOR UPDATE row locks to prevent double-spend)
    const seenIngredients = new Set<string>();
    for (let i = 0; i < data.items.length; i++) {
      const resolved = resolvedPerItem[i];
      for (const ing of resolved.ingredients) {
        if (seenIngredients.has(ing.ingredientId)) continue;
        seenIngredients.add(ing.ingredientId);

        const inv = await ensureInventoryRow(tx, data.branchId, ing.ingredientId);

        // Calculate net delta: sum across all items for this ingredient
        let netDelta = 0;
        for (let j = 0; j < data.items.length; j++) {
          const r = resolvedPerItem[j];
          const match = r.ingredients.find((x) => x.ingredientId === ing.ingredientId);
          if (match) netDelta += match.quantity;
        }

        const newQty = inv.quantity - netDelta;
        // Authoritative re-check under FOR UPDATE: a concurrent order may
        // have spent the same stock between the read-only check and here.
        if (netDelta > 0 && newQty < 0) {
          throw new OrderInsufficientStockError([
            `${netConsumption.get(ing.ingredientId)?.name ?? ing.ingredientName}: stok berubah saat memproses (sisa ${inv.quantity}), transaksi tidak dapat diproses`,
          ]);
        }
        await tx
          .update(inventory)
          .set({ quantity: newQty, lastUpdated: new Date() })
          .where(eq(inventory.id, inv.id));

        await tx.insert(stockLedger).values({
          branchId: data.branchId,
          ingredientId: ing.ingredientId,
          type: netDelta > 0 ? "OUT" : "IN",
          quantity: Math.abs(netDelta),
          balance: newQty,
          reference: newOrder.id,
          notes:
            netDelta > 0
              ? `POS Order ${newOrder.id.slice(0, 8)}`
              : `Exclusion restore: ${newOrder.id.slice(0, 8)}`,
        });
      }
    }

    return newOrder;
  });

  await logSystemAction(
    user,
    "Create Order",
    `Order #${order.orderCode ?? order.id.slice(0, 8)} (${data.channel}) Rp${totalAmount.toLocaleString()} dibuat oleh ${user.name}`,
  );
  await logAudit(user, "orders", order.id, "CREATE", undefined, order);

  return order;
}

export const createOrder = createServerFn({ method: "POST" })
  .validator((data: CreateOrderInput) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return createOrderCore(user, data);
  });

/** Filters shared by the history list and its row count. */
/** An `order_channel` value. Derived from the same const array the pgEnum is
 *  built from, so adding a channel widens this and the column together. */
type OrderChannel = (typeof ORDER_CHANNEL_VALUES)[number];

export interface OrderFilters {
  branchId?: string;
  dateFrom?: string;
  dateTo?: string;
  status?: string;
  search?: string;
  /**
   * Typed as the enum union rather than `string` because `orders.channel` is a
   * pgEnum column: `eq(orders.channel, <string>)` does not typecheck, and the
   * only way it ever compiled was the caller passing the validator's already-
   * narrowed value. Declaring `string` here made the scope builder (the shared
   * `ordersScopeClauses`) the one place that could not hold a valid channel.
   *
   * Safe for the boundary: every `createServerFn` using `OrderFilters`
   * normalizes through `z.enum(ORDER_CHANNEL_VALUES).optional().catch(undefined)`
   * first, so a raw/garbage string never reaches this type.
   */
  channel?: OrderChannel;
  limit?: number;
  page?: number;
}

/**
 * Single source of truth for "which orders may this user see in history".
 *
 * Both `getOrders` (the paged rows) and `countOrders` (the row total) build
 * their WHERE clause here, so the count can never drift from the list it
 * describes — a badge reading "137" next to a list that shows a different
 * 137 would be worse than no badge at all.
 */
function ordersScopeClauses(user: AppUser, data: OrderFilters): SQL[] {
  // Role-scoped branch bound (branch-visibility pattern): central roles
  // (super_admin / admin_pusat) may read any branch — or all branches when
  // no branch is requested — area managers only their assigned branches,
  // and branch admins only their own session branch, even if the client
  // sends a different branch id.
  const whereClauses: SQL[] = [];
  // Soft-deleted orders never appear in history lists (tombstone pattern).
  whereClauses.push(isNull(orders.deletedAt));
  if (user.role === "branch_admin" && user.branchId) {
    whereClauses.push(eq(orders.branchId, user.branchId));
  } else if (user.role === "area_manager") {
    const assigned = user.assignedBranches ?? [];
    whereClauses.push(
      data.branchId && assigned.includes(data.branchId)
        ? eq(orders.branchId, data.branchId)
        : inArray(orders.branchId, assigned),
    );
  } else if (data.branchId) {
    whereClauses.push(eq(orders.branchId, data.branchId));
  }

  // Optional date range bound. Dates arrive as "YYYY-MM-DD" and are
  // compared against the order's Jakarta-local calendar day (same pattern
  // as finance.ts) so the boundary matches what the store sees.
  if (data.dateFrom) {
    whereClauses.push(
      sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${data.dateFrom}`,
    );
  }
  if (data.dateTo) {
    whereClauses.push(
      sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${data.dateTo}`,
    );
  }

  // Optional channel bound (e.g. POS history filtered to ShopeeFood only).
  if (data.channel) {
    whereClauses.push(eq(orders.channel, data.channel));
  }

  return whereClauses;
}

export const getOrders = createServerFn({ method: "GET" })
  .validator((data: OrderFilters) => ({
    ...data,
    // Normalize the channel filter at the boundary: only the enum's values
    // are meaningful; anything else (including "" and garbage) → undefined.
    channel: z.enum(ORDER_CHANNEL_VALUES).optional().catch(undefined).parse(data.channel),
  }))
  .handler(async ({ data }) => {
    const user = await requireAuth();

    const limit = data.limit ?? 20;
    const offset = (data.page ?? 0) * limit;

    const whereClauses = ordersScopeClauses(user, data);

    const result = await db
      .select({
        id: orders.id,
        branchId: orders.branchId,
        branchName: branches.name,
        channel: orders.channel,
        subtotal: orders.subtotal,
        taxAmount: orders.taxAmount,
        totalAmount: orders.totalAmount,
        totalCogs: orders.totalCogs,
        orderCode: orders.orderCode,
        customerName: orders.customerName,
        paymentMethod: orders.paymentMethod,
        voucherCode: orders.voucherCode,
        voucherDiscount: orders.voucherDiscount,
        status: orders.status,
        voidReason: orders.voidReason,
        notes: orders.notes,
        shiftId: orders.shiftId,
        createdAt: orders.createdAt,
        completedAt: orders.completedAt,
      })
      .from(orders)
      .leftJoin(branches, eq(branches.id, orders.branchId))
      .where(whereClauses.length > 0 ? and(...whereClauses) : undefined)
      .orderBy(desc(orders.createdAt))
      .limit(limit)
      .offset(offset);

    return result;
  });

/**
 * Total number of orders matching a history filter, ignoring pagination.
 *
 * The POS history badge used to render `rows.length`, which is capped by the
 * page size — so a busy branch saw a permanent "20" no matter how many orders
 * had actually been placed. Counting separately lets the UI state the real
 * number ("20 dari 137") instead of implying the list stops at the page size.
 */
export const countOrders = createServerFn({ method: "GET" })
  .validator((data: OrderFilters) => ({
    ...data,
    channel: z.enum(ORDER_CHANNEL_VALUES).optional().catch(undefined).parse(data.channel),
  }))
  .handler(async ({ data }) => {
    const user = await requireAuth();

    const whereClauses = ordersScopeClauses(user, data);

    const [row] = await db
      .select({ count: sql<number>`COUNT(*)::int` })
      .from(orders)
      .where(whereClauses.length > 0 ? and(...whereClauses) : undefined);

    return row?.count ?? 0;
  });

export const getOrderWithItems = createServerFn({ method: "GET" })
  .validator((data: { id: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();

    const [row] = await db
      .select({
        order: orders,
        branchName: branches.name,
        branchLocation: branches.location,
        branchPhone: branches.phone,
      })
      .from(orders)
      .leftJoin(branches, eq(branches.id, orders.branchId))
      .where(eq(orders.id, data.id))
      .limit(1);
    if (!row) return null;
    const order = row.order;

    // Detail view stays inside the same role-based branch bound as the list:
    // branch admins may only open their own branch's orders, area managers
    // only orders from their assigned branches.
    if (user.role === "branch_admin" && user.branchId && order.branchId !== user.branchId) {
      return null;
    }
    if (user.role === "area_manager" && !(user.assignedBranches ?? []).includes(order.branchId)) {
      return null;
    }

    const items = await db
      .select({
        id: orderItems.id,
        recipeId: orderItems.recipeId,
        recipeName: recipes.name,
        quantity: orderItems.quantity,
        price: orderItems.price,
        cogsAtTransaction: orderItems.cogsAtTransaction,
        notes: orderItems.notes,
      })
      .from(orderItems)
      .leftJoin(recipes, eq(orderItems.recipeId, recipes.id))
      .where(eq(orderItems.orderId, data.id));

    const itemIds = items.map((i) => i.id);
    // Structured modifier rows: each applied option carries its group id + name
    // and its own name/price/exclusion flag, so history views (order-history,
    // POS history sidebar, receipts) can render "Group: options" instead of a
    // flat name list. Soft-deleted groups/modifiers are still joined — the
    // rows are preserved precisely so history keeps resolving them.
    let mods: {
      orderItemId: string;
      modifierGroupId: string;
      modifierGroupName: string | null;
      modifierId: string;
      modifierName: string | null;
      modifierAlias: string | null;
      isExclusion: boolean | null;
      price: number | null;
    }[] = [];
    if (itemIds.length > 0) {
      mods = await db
        .select({
          orderItemId: orderItemModifiers.orderItemId,
          modifierGroupId: orderItemModifiers.modifierGroupId,
          modifierGroupName: modifierGroups.name,
          modifierId: orderItemModifiers.modifierId,
          modifierName: modifiers.name,
          modifierAlias: modifiers.alias,
          isExclusion: modifiers.isExclusion,
          price: modifiers.price,
        })
        .from(orderItemModifiers)
        .leftJoin(modifiers, eq(orderItemModifiers.modifierId, modifiers.id))
        .leftJoin(modifierGroups, eq(orderItemModifiers.modifierGroupId, modifierGroups.id))
        .where(inArray(orderItemModifiers.orderItemId, itemIds));
    }

    return {
      ...order,
      branchName: row.branchName,
      branchLocation: row.branchLocation,
      branchPhone: row.branchPhone,
      items: items.map((i) => ({
        ...i,
        modifiers: mods
          .filter((m) => m.orderItemId === i.id)
          .map((m) => ({
            modifierGroupId: m.modifierGroupId,
            modifierGroupName: m.modifierGroupName,
            modifierId: m.modifierId,
            // Same fallback as the POS menu (getPosMenu): alias is the
            // operator-facing option label; name is the linked ingredient or
            // menu for ingredient/recipe-kind options.
            modifierName: modifierDisplayName(m.modifierName, m.modifierAlias),
            isExclusion: m.isExclusion ?? false,
            price: m.price ?? 0,
          })),
      })),
    };
  });

// User-parameterized core (ADR-0015). Mirrors the wrapper's auth. The status
// edge lives in `order-fsm.ts`; this function only adds the human-facing log.
export async function completeOrderCore(user: AppUser, data: { orderId: string }) {
  const result = await transitionOrder(data.orderId, "complete", user);
  if (!result.success) throw new Error(result.error.message);

  await logSystemAction(
    user,
    "Complete Order",
    `Order #${result.order.orderCode ?? result.order.id.slice(0, 8)} diselesaikan oleh ${user.name}`,
  );
  await logAudit(user, "orders", data.orderId, "STATUS_CHANGE", result.previous, result.order);

  return result.order;
}

export const completeOrder = createServerFn({ method: "POST" })
  .validator((data: { orderId: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return completeOrderCore(user, data);
  });

// Voiding has one writer: `transitionOrder(..., "void")` in order-fsm.ts. The
// edge's effects restore the order's frozen ingredient consumption, write the
// Kartu Stok rows, close any pending cancel request, and notify the requester.
//
// Branch bound mirrors getOrders/getOrderWithItems: area managers may only void
// orders from their assigned branches (enforced by the FSM rule).
export async function voidOrderCore(user: AppUser, data: { orderId: string; reason: string }) {
  await requireOpenPeriod(user);

  const result = await transitionOrder(data.orderId, "void", user, { reason: data.reason });
  if (!result.success) throw new Error(result.error.message);

  const order = result.order;
  await logSystemAction(
    user,
    "Void Order",
    `Order #${order.orderCode ?? order.id.slice(0, 8)} dibatalkan oleh ${user.name}. Alasan: ${data.reason}`,
    "Warning",
  );
  await logAudit(user, "orders", data.orderId, "STATUS_CHANGE", result.previous, order);

  return order;
}

export const voidOrder = createServerFn({ method: "POST" })
  .validator((data: { orderId: string; reason: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "admin_pusat", "area_manager");
    return voidOrderCore(user, data);
  });

// User-parameterized core (ADR-0015). Mirrors the wrapper's auth.
export async function updateOrderStatusCore(
  user: AppUser,
  data: { orderId: string; newStatus: OrderTargetStatus },
) {
  const result = await transitionOrder(data.orderId, ORDER_STATUS_EVENT[data.newStatus], user);
  if (!result.success) throw new Error(result.error.message);

  await logAudit(user, "orders", data.orderId, "STATUS_CHANGE", result.previous, result.order);

  return result.order;
}

export const updateOrderStatus = createServerFn({ method: "POST" })
  .validator(
    z.object({
      orderId: z.string(),
      // New is intentionally absent: there is no edge back to it.
      newStatus: z.enum(ORDER_TARGET_STATUSES),
    }),
  )
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return updateOrderStatusCore(user, data);
  });

// ─── Print Request (Re-print Approval Flow) ───

// User-parameterized core (ADR-0015). Mirrors the wrapper's auth. Returning an
// already-pending request is a `{...existing, alreadyPending:true}` signal, not
// a throw — callers must narrow the union before reading `alreadyPending`.
// (No role guard; any authenticated user may request a reprint.)
export async function requestReprintCore(
  user: AppUser,
  data: { orderId: string; requestType?: string },
) {
  // Return existing Pending request (don't create duplicates)
  const [existing] = await db
    .select()
    .from(printRequests)
    .where(and(eq(printRequests.orderId, data.orderId), eq(printRequests.status, "Pending")))
    .limit(1);

  if (existing) {
    return { ...existing, alreadyPending: true };
  }

  const [req] = await db
    .insert(printRequests)
    .values({
      orderId: data.orderId,
      requestType: data.requestType ?? "reprint",
      requestedBy: user.id,
      status: "Pending",
    })
    .returning();

  await logSystemAction(
    user,
    "Request Reprint",
    `Permintaan cetak ulang untuk order #${data.orderId.slice(0, 8)} oleh ${user.name}`,
  );

  return req;
}

export const requestReprint = createServerFn({ method: "POST" })
  .validator((data: { orderId: string; requestType?: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return requestReprintCore(user, data);
  });

export const getReprintRequestStatus = createServerFn({ method: "GET" })
  .validator((data: { orderId: string }) => data)
  .handler(async ({ data }) => {
    await requireAuth();

    const [req] = await db
      .select({
        id: printRequests.id,
        orderId: printRequests.orderId,
        status: printRequests.status,
        approvedBy: printRequests.approvedBy,
        approvedAt: printRequests.approvedAt,
        createdAt: printRequests.createdAt,
      })
      .from(printRequests)
      .where(eq(printRequests.orderId, data.orderId))
      .orderBy(desc(printRequests.createdAt))
      .limit(1);

    return req ?? null;
  });

export const getPendingPrintRequests = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string } | null | undefined) => data ?? {})
  .handler(async ({ data }) => {
    await requireAuth();

    const conditions = [eq(printRequests.status, "Pending")];
    if (data.branchId) {
      conditions.push(eq(orders.branchId, data.branchId));
    }

    const result = await db
      .select({
        id: printRequests.id,
        orderId: printRequests.orderId,
        requestType: printRequests.requestType,
        requestedBy: printRequests.requestedBy,
        requestedByName: users.name,
        status: printRequests.status,
        createdAt: printRequests.createdAt,
        orderCode: orders.orderCode,
        orderChannel: orders.channel,
        orderTotal: orders.totalAmount,
        orderCreatedAt: orders.createdAt,
      })
      .from(printRequests)
      .leftJoin(orders, eq(printRequests.orderId, orders.id))
      .leftJoin(users, eq(printRequests.requestedBy, users.id))
      .where(and(...conditions))
      .orderBy(desc(printRequests.createdAt));

    return result;
  });

// User-parameterized core (ADR-0015). Mirrors the wrapper's auth.
export async function approveReprintCore(user: AppUser, data: { requestId: string }) {
  const [old] = await db
    .select()
    .from(printRequests)
    .where(eq(printRequests.id, data.requestId))
    .limit(1);

  if (!old) throw new Error("Print request not found");
  const approvedStatus = printRequestLifecycle.assert(
    old.status,
    "approve",
    "Request sudah diproses",
  );

  const [req] = await db
    .update(printRequests)
    .set({
      status: approvedStatus,
      approvedBy: user.id,
      approvedAt: new Date(),
    })
    .where(eq(printRequests.id, data.requestId))
    .returning();

  // Notify the requesting cashier
  await db.insert(systemNotifications).values({
    userId: old.requestedBy,
    title: "Print Request Approved",
    message: `Permintaan cetak ulang untuk order #${old.orderId.slice(0, 8)} telah disetujui. Klik tombol Cetak untuk mencetak.`,
    type: "info",
  });

  await logSystemAction(
    user,
    "Approve Reprint",
    `Print request #${data.requestId.slice(0, 8)} diapprove oleh ${user.name}`,
  );
  await logAudit(user, "printRequests", data.requestId, "STATUS_CHANGE", old, req);

  return req;
}

export const approveReprint = createServerFn({ method: "POST" })
  .validator((data: { requestId: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return approveReprintCore(user, data);
  });

// User-parameterized core (ADR-0015). Mirrors the wrapper's auth.
export async function rejectReprintCore(user: AppUser, data: { requestId: string }) {
  const [old] = await db
    .select()
    .from(printRequests)
    .where(eq(printRequests.id, data.requestId))
    .limit(1);

  if (!old) throw new Error("Print request not found");
  // Only a Pending request can be rejected — mirrors approveReprintCore. A
  // Consumed request has already been printed; flipping it to Rejected would
  // rewrite history with no effect on the paper already in the customer's hand.
  const rejectedStatus = printRequestLifecycle.assert(
    old.status,
    "reject",
    "Request sudah diproses",
  );

  const [req] = await db
    .update(printRequests)
    .set({
      status: rejectedStatus,
      approvedBy: user.id,
      approvedAt: new Date(),
    })
    .where(and(eq(printRequests.id, data.requestId), eq(printRequests.status, "Pending")))
    .returning();
  if (!req) throw new Error("Request sudah diproses");

  // Notify the requesting cashier
  await db.insert(systemNotifications).values({
    userId: old.requestedBy,
    title: "Print Request Rejected",
    message: `Permintaan cetak ulang untuk order #${old.orderId.slice(0, 8)} ditolak`,
    type: "warning",
  });

  await logSystemAction(
    user,
    "Reject Reprint",
    `Print request #${data.requestId.slice(0, 8)} ditolak oleh ${user.name}`,
  );

  return req;
}

export const rejectReprint = createServerFn({ method: "POST" })
  .validator((data: { requestId: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return rejectReprintCore(user, data);
  });

// User-parameterized core (ADR-0015). Mirrors the wrapper's auth.
export async function consumePrintRequestCore(user: AppUser, data: { requestId: string }) {
  const [old] = await db
    .select()
    .from(printRequests)
    .where(eq(printRequests.id, data.requestId))
    .limit(1);

  if (!old) throw new Error("Print request not found");
  const consumedStatus = printRequestLifecycle.assert(
    old.status,
    "consume",
    "Hanya request dengan status Approved yang dapat dikonsumsi",
  );

  const [req] = await db
    .update(printRequests)
    .set({
      status: consumedStatus,
    })
    .where(eq(printRequests.id, data.requestId))
    .returning();

  await logSystemAction(
    user,
    "Consume Print Request",
    `Print request #${data.requestId.slice(0, 8)} telah digunakan oleh ${user.name}`,
  );
  await logAudit(user, "printRequests", data.requestId, "STATUS_CHANGE", old, req);

  return req;
}

export const consumePrintRequest = createServerFn({ method: "POST" })
  .validator((data: { requestId: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return consumePrintRequestCore(user, data);
  });

// ─── Cancel Requests ───

/**
 * A cancel request that already exists in `Pending` for the order, returned by
 * `createCancelRequestCore` instead of queueing a duplicate. Same convention as
 * `requestReprintCore`: the flag is the signal, not a throw, because asking
 * twice is what a double tap looks like and the cashier did nothing wrong.
 */
export type ExistingCancelRequest = typeof cancelRequests.$inferSelect & {
  alreadyPending: true;
};

// User-parameterized core (ADR-0015). Mirrors the wrapper's auth.
export async function createCancelRequestCore(
  user: AppUser,
  data: {
    orderId: string;
    reason: "Stok Habis" | "Salah Input" | "Customer Cancel";
    detail?: string;
  },
): Promise<typeof cancelRequests.$inferSelect | ExistingCancelRequest> {
  const [order] = await db
    .select({ id: orders.id, status: orders.status })
    .from(orders)
    .where(eq(orders.id, data.orderId))
    .limit(1);

  if (!order) throw new Error("Order not found");
  // A request against an order that is already cancelled can never be approved
  // (see approveCancelRequestCore), so refusing it here is the difference
  // between a cashier who is told "this order is already cancelled" and a row
  // that sits in the review queue forever.
  if (order.status === "Void") throw new Error("Order sudah dibatalkan");

  // One open request per order. Without this, a double tap (or a second tab,
  // or a stale POS row) queues a second request that the approver then has to
  // chase: approving the first voids the order, and the second can only ever
  // answer "Order sudah dibatalkan".
  const [existing] = await db
    .select()
    .from(cancelRequests)
    .where(
      and(
        eq(cancelRequests.orderId, data.orderId),
        eq(cancelRequests.status, "Pending"),
        isNull(cancelRequests.deletedAt),
      ),
    )
    .limit(1);
  if (existing) return { ...existing, alreadyPending: true as const };

  const [req] = await db
    .insert(cancelRequests)
    .values({
      orderId: data.orderId,
      reason: data.reason,
      detail: data.detail,
      requestedBy: user.id,
      status: "Pending",
    })
    .returning();

  await logSystemAction(
    user,
    "Create Cancel Request",
    `Cancel request untuk order #${data.orderId.slice(0, 8)} dibuat oleh ${user.name}. Alasan: ${data.reason}`,
  );

  return req;
}

export const createCancelRequest = createServerFn({ method: "POST" })
  .validator(
    (data: {
      orderId: string;
      reason: "Stok Habis" | "Salah Input" | "Customer Cancel";
      detail?: string;
    }) => data,
  )
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return createCancelRequestCore(user, data);
  });

export const getCancelRequests = createServerFn({ method: "GET" })
  .validator((data: { status?: string; branchId?: string }) => ({
    status: z
      .enum(["Pending", "Executed", "Rejected"])
      .optional()
      .catch(undefined)
      .parse(data.status),
    branchId: data.branchId,
  }))
  .handler(async ({ data }) => {
    await requireAuth();

    const conditions = [];
    // Soft-deleted requests never appear in the review list (tombstone).
    conditions.push(isNull(cancelRequests.deletedAt));
    if (data.status) {
      conditions.push(eq(cancelRequests.status, data.status));
    }
    if (data.branchId) {
      conditions.push(eq(orders.branchId, data.branchId));
    }

    const result = await db
      .select({
        id: cancelRequests.id,
        orderId: cancelRequests.orderId,
        reason: cancelRequests.reason,
        detail: cancelRequests.detail,
        requestedBy: cancelRequests.requestedBy,
        requestedByName: users.name,
        status: cancelRequests.status,
        createdAt: cancelRequests.createdAt,
      })
      .from(cancelRequests)
      .leftJoin(users, eq(cancelRequests.requestedBy, users.id))
      .leftJoin(orders, eq(cancelRequests.orderId, orders.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(cancelRequests.createdAt));

    return result;
  });

/**
 * The order an approval voided, plus `alreadyVoid` when it was already
 * cancelled by another path — callers narrow on the flag before promising the
 * user that *this* click restored stock.
 */
export type ApprovedCancelOrder = typeof orders.$inferSelect & { alreadyVoid?: true };

// User-parameterized core (ADR-0015), so integration tests can drive it with an
// impersonated actor. It also re-checks the role the wrapper delegates to —
// see the guard below.
//
// Approving a cancel request *executes* it: the order is voided and its
// inventory restored in the same transaction, so the approver does not have to
// hand the request back for a second person to action. `Approved` is not a
// state in the enum — the legacy intermediate was retired and its rows migrated
// to `Executed` (drizzle 0067).
//
// Because approval is now the step that mutates stock, the transition is
// claimed with a conditional UPDATE. Two concurrent approvals cannot both move
// the request out of "Pending", which is what would otherwise restore the same
// inventory twice.
//
// The claim is what closes a request whose order was cancelled by another path
// (a direct void from the POS, or an earlier request for the same order). That
// used to throw and roll the claim back, so the request stayed `Pending` and
// every later approval answered "Order sudah dibatalkan" — a row that could
// never be cleared from the review queue. The request is resolved now and the
// caller is told the order was already gone; inventory is *not* restored a
// second time.
export async function approveCancelRequestCore(
  user: AppUser,
  data: { requestId: string },
): Promise<ApprovedCancelOrder> {
  await requireOpenPeriod(user);

  // Server-side mirror of the /cancel-requests RoleGuard. The page only offers
  // Approve/Reject to these roles; the endpoint previously accepted any signed-in
  // user, so a branch_admin could approve their own request and void their own
  // order. Harmless-ish while approval was inert, not harmless now.
  if (user.role !== "super_admin" && user.role !== "area_manager") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | area_manager)`,
    );
  }

  const [old] = await db
    .select()
    .from(cancelRequests)
    .where(eq(cancelRequests.id, data.requestId))
    .limit(1);

  if (!old) throw new Error("Cancel request not found");
  // Read-time guard for the common case; the conditional UPDATE below is the
  // authoritative race guard. The message is the one callers already show.
  const executedStatus = cancelRequestLifecycle.assert(
    old.status,
    "execute",
    "Request sudah diproses",
  );

  const [order] = await db.select().from(orders).where(eq(orders.id, old.orderId)).limit(1);
  if (!order) throw new Error("Order not found");

  const outcome = await db.transaction(async (tx) => {
    // Claim the request: only the caller whose conditional UPDATE matches a row
    // proceeds to the void. A second concurrent approval matches nothing and
    // bails out below, so the stock restore cannot run twice. This is the
    // authoritative guard — an order that is already Void because of an
    // earlier approval is reported as "already processed", which is what
    // actually happened.
    const [claimed] = await tx
      .update(cancelRequests)
      .set({ status: executedStatus, approvedBy: user.id, approvedAt: new Date() })
      .where(and(eq(cancelRequests.id, data.requestId), eq(cancelRequests.status, "Pending")))
      .returning();

    if (!claimed) throw new Error("Request sudah diproses");

    // Void through the same FSM edge the POS uses, so the stock restore and
    // pending-request cleanup cannot drift between the two paths.
    const voided = await transitionOrderTx(tx, old.orderId, "void", user, {
      reason: `Cancel: ${old.reason}`,
    });

    // Someone else already cancelled this order while the request waited. The
    // claim above still commits (the request is resolved), but the stock was
    // restored by that other path, so restoring again here would inflate it.
    if (!voided.success) {
      if (voided.error.name === "OrderAlreadyVoidError") {
        return { order, alreadyVoid: true as const };
      }
      throw new Error(voided.error.message);
    }

    return { order: voided.order, alreadyVoid: false as const };
  });

  // Notify the requesting cashier that it is done — including the case where
  // their request was closed because the order had already been cancelled.
  await db.insert(systemNotifications).values({
    userId: old.requestedBy,
    title: outcome.alreadyVoid ? "Cancel Request Ditutup" : "Cancel Request Approved",
    message: outcome.alreadyVoid
      ? `Permintaan pembatalan untuk order #${old.orderId.slice(0, 8)} ditutup karena pesanannya sudah dibatalkan sebelumnya.`
      : `Permintaan pembatalan untuk order #${old.orderId.slice(0, 8)} telah disetujui dan langsung dibatalkan. Stok telah dikembalikan.`,
    type: "info",
  });

  await logSystemAction(
    user,
    "Approve Cancel Request",
    outcome.alreadyVoid
      ? `Cancel request #${data.requestId.slice(0, 8)} ditutup oleh ${user.name}; order #${order.orderCode ?? order.id.slice(0, 8)} sudah dibatalkan sebelumnya.`
      : `Cancel request #${data.requestId.slice(0, 8)} diapprove oleh ${user.name}; order #${order.orderCode ?? order.id.slice(0, 8)} langsung dibatalkan. Alasan: ${old.reason}`,
  );
  await logAudit(user, "cancelRequests", data.requestId, "STATUS_CHANGE", old, {
    ...old,
    status: "Executed" as const,
  });
  if (!outcome.alreadyVoid) {
    await logAudit(user, "orders", old.orderId, "STATUS_CHANGE", order, outcome.order);
  }

  return outcome.alreadyVoid ? { ...outcome.order, alreadyVoid: true as const } : outcome.order;
}

export const approveCancelRequest = createServerFn({ method: "POST" })
  .validator((data: { requestId: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return approveCancelRequestCore(user, data);
  });

// User-parameterized core (ADR-0015). Re-checks the role the wrapper delegates
// to, as approveCancelRequestCore does.
export async function rejectCancelRequestCore(user: AppUser, data: { requestId: string }) {
  // Same guard as approve (see approveCancelRequestCore).
  if (user.role !== "super_admin" && user.role !== "area_manager") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | area_manager)`,
    );
  }

  const [old] = await db
    .select()
    .from(cancelRequests)
    .where(eq(cancelRequests.id, data.requestId))
    .limit(1);

  if (!old) throw new Error("Cancel request not found");

  // Conditional UPDATE so a concurrent approve cannot also claim the request.
  const [req] = await db
    .update(cancelRequests)
    .set({
      status: cancelRequestLifecycle.assert(old.status, "reject", "Request sudah diproses"),
      approvedBy: user.id,
      approvedAt: new Date(),
    })
    .where(and(eq(cancelRequests.id, data.requestId), eq(cancelRequests.status, "Pending")))
    .returning();

  if (!req) throw new Error("Request sudah diproses");

  // Notify the requesting cashier
  await db.insert(systemNotifications).values({
    userId: old.requestedBy,
    title: "Cancel Request Rejected",
    message: `Permintaan pembatalan untuk order #${old.orderId.slice(0, 8)} ditolak`,
    type: "warning",
  });

  await logSystemAction(
    user,
    "Reject Cancel Request",
    `Cancel request #${data.requestId.slice(0, 8)} ditolak oleh ${user.name}`,
  );

  return req;
}

export const rejectCancelRequest = createServerFn({ method: "POST" })
  .validator((data: { requestId: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return rejectCancelRequestCore(user, data);
  });

// ─── Active Requests for Orders (POS polling source) ───

export const getActiveRequestsForOrders = createServerFn({ method: "GET" })
  .validator((data: { orderIds: string[] }) => data)
  .handler(async ({ data }) => {
    await requireAuth();

    if (data.orderIds.length === 0) return [];

    // Get latest print request per order (Pending or Approved)
    const printReqs = await db
      .select({
        id: printRequests.id,
        orderId: printRequests.orderId,
        status: printRequests.status,
        createdAt: printRequests.createdAt,
      })
      .from(printRequests)
      .where(
        and(
          inArray(printRequests.orderId, data.orderIds),
          inArray(printRequests.status, ["Pending", "Approved"]),
        ),
      )
      .orderBy(desc(printRequests.createdAt));

    // Get latest cancel request per order (still open: Pending)
    const cancelReqs = await db
      .select({
        id: cancelRequests.id,
        orderId: cancelRequests.orderId,
        status: cancelRequests.status,
        reason: cancelRequests.reason,
        createdAt: cancelRequests.createdAt,
      })
      .from(cancelRequests)
      .where(
        and(inArray(cancelRequests.orderId, data.orderIds), eq(cancelRequests.status, "Pending")),
      )
      .orderBy(desc(cancelRequests.createdAt));

    // Deduplicate to latest per orderId
    const latestPrint = new Map<string, { id: string; status: string; createdAt: Date }>();
    for (const r of printReqs) {
      if (!latestPrint.has(r.orderId)) {
        latestPrint.set(r.orderId, { id: r.id, status: r.status, createdAt: r.createdAt });
      }
    }

    const latestCancel = new Map<
      string,
      { id: string; status: string; reason: string; createdAt: Date }
    >();
    for (const r of cancelReqs) {
      if (!latestCancel.has(r.orderId)) {
        latestCancel.set(r.orderId, {
          id: r.id,
          status: r.status,
          reason: r.reason,
          createdAt: r.createdAt,
        });
      }
    }

    // Combine into a single result per order
    const result: Array<{
      orderId: string;
      print: { requestId: string; status: string; createdAt: Date } | null;
      cancel: { requestId: string; status: string; reason: string; createdAt: Date } | null;
    }> = [];

    for (const orderId of data.orderIds) {
      const rawPrint = latestPrint.get(orderId) ?? null;
      const rawCancel = latestCancel.get(orderId) ?? null;
      const print = rawPrint
        ? { requestId: rawPrint.id, status: rawPrint.status, createdAt: rawPrint.createdAt }
        : null;
      const cancel = rawCancel
        ? {
            requestId: rawCancel.id,
            status: rawCancel.status,
            reason: rawCancel.reason,
            createdAt: rawCancel.createdAt,
          }
        : null;
      if (print || cancel) {
        result.push({ orderId, print, cancel });
      }
    }

    return result;
  });

// ─── Soft Delete (admin housekeeping) ──────────────────────────────────
// Tombstones a row (deleted_at = now) instead of hard-deleting it. Orders,
// sessions and cancel requests are all referenced by other tables (order
// items, shift cash math, order status), so a hard delete would either fail
// on FKs or corrupt the audit trail. A tombstone hides the row from history
// lists while every reference and aggregate stays intact.

/** Shared guard: only central admins may tombstone history rows. */
async function requireHistoryDeleteRole() {
  return requireRole("super_admin", "admin_pusat");
}

export const softDeleteOrder = createServerFn({ method: "POST" })
  .validator((data: { orderId: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireHistoryDeleteRole();

    const [existing] = await db.select().from(orders).where(eq(orders.id, data.orderId)).limit(1);
    if (!existing) throw new Error("Order tidak ditemukan");
    if (existing.deletedAt) throw new Error("Order sudah dihapus");

    const [updated] = await db
      .update(orders)
      .set({ deletedAt: new Date() })
      .where(eq(orders.id, data.orderId))
      .returning();

    await logSystemAction(
      user,
      "Delete Order",
      `Order #${existing.orderCode ?? existing.id.slice(0, 8)} dihapus dari riwayat oleh ${user.name}`,
      "Warning",
    );
    await logAudit(user, "orders", data.orderId, "DELETE", existing, updated);

    return { success: true };
  });

export const softDeleteShiftSession = createServerFn({ method: "POST" })
  .validator((data: { sessionId: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin");

    const [existing] = await db
      .select()
      .from(shiftSessions)
      .where(eq(shiftSessions.id, data.sessionId))
      .limit(1);
    if (!existing) throw new Error("Sesi shift tidak ditemukan");
    if (existing.deletedAt) throw new Error("Sesi shift sudah dihapus");

    const [updated] = await db
      .update(shiftSessions)
      .set({ deletedAt: new Date() })
      .where(eq(shiftSessions.id, data.sessionId))
      .returning();

    await logSystemAction(
      user,
      "Delete Shift Session",
      `Sesi shift ${existing.id.slice(0, 8)} dihapus dari riwayat oleh ${user.name}`,
      "Warning",
    );
    await logAudit(user, "shiftSessions", data.sessionId, "DELETE", existing, updated);

    return { success: true };
  });

export const softDeleteCancelRequest = createServerFn({ method: "POST" })
  .validator((data: { requestId: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "admin_pusat");

    const [existing] = await db
      .select()
      .from(cancelRequests)
      .where(eq(cancelRequests.id, data.requestId))
      .limit(1);
    if (!existing) throw new Error("Permintaan tidak ditemukan");
    if (existing.deletedAt) throw new Error("Permintaan sudah dihapus");
    // A pending request still needs review — reject it first, then tombstone.
    if (existing.status === "Pending") {
      throw new Error("Tolak permintaan terlebih dahulu sebelum menghapus");
    }

    const [updated] = await db
      .update(cancelRequests)
      .set({ deletedAt: new Date() })
      .where(eq(cancelRequests.id, data.requestId))
      .returning();

    await logSystemAction(
      user,
      "Delete Cancel Request",
      `Permintaan pembatalan ${existing.id.slice(0, 8)} dihapus dari riwayat oleh ${user.name}`,
      "Warning",
    );
    await logAudit(user, "cancelRequests", data.requestId, "DELETE", existing, updated);

    return { success: true };
  });
