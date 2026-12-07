import { createServerFn } from "@tanstack/react-start";
import { db } from "#/lib/server/db";
import { getCentralWarehouse } from "./central-warehouse";
import {
  inventory,
  stockLedger,
  ingredients,
  branches,
  recipes,
  stockOpnames,
  stockOpnameItems,
  systemNotifications,
  areaManagerBranches,
  orders,
  scmTransfers,
} from "#/db/schema";
import { alias } from "drizzle-orm/pg-core";
import { eq, and, or, desc, asc, count, inArray, sql, ilike, ne, isNull } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { fuzzySearch, fuzzyRank } from "./fuzzy";
import { requireAuth, requireRole } from "./auth";
import { requireOpenPeriod } from "./period-lock";
import type { AppUser } from "./auth";
import { logSystemAction, logAudit } from "./logging";
import { escapeHtml, buildPrintHtml } from "./html-utils";
import { DrizzleQueryError } from "drizzle-orm";
import { describeDbError } from "./db-errors";
import { roundQuantity, formatQuantity } from "#/lib/utils";
import { ensureInventoryRow } from "./sales-data";
import { branchCatalogClause, stockOpnameCatalogItemIds } from "./branch-catalog";
import { assertAdjustmentBranchScope, STOCK_ADJUSTMENT_ROLES } from "./stock-adjustment-scope";
import { stockOpnameLifecycle } from "#/lib/lifecycles";

/**
 * Branch bound shared by every stock-opname transition. The UI shows the sheet
 * to supervisors, but the server must not trust it: an area manager may only
 * touch assigned branches, a branch admin only its own, and Admin Pusat only
 * the central warehouse it owns.
 */
async function assertStockOpnameBranchAccess(user: AppUser, branchId: string) {
  if (user.role === "super_admin") return;
  if (user.role === "branch_admin") {
    if (user.branchId === branchId) return;
    throw new Error("Unauthorized: you can only submit Stock Opnames for your branch");
  }
  if (user.role === "area_manager") {
    const assigned = await db
      .select({ branchId: areaManagerBranches.branchId })
      .from(areaManagerBranches)
      .where(eq(areaManagerBranches.userId, user.id));
    if (assigned.some((row) => row.branchId === branchId)) return;
    throw new Error("Unauthorized: Area Manager hanya dapat mengakses cabang yang ditugaskan");
  }
  if (user.role === "admin_pusat") {
    const central = await getCentralWarehouse(db);
    if (central?.id === branchId) return;
    throw new Error("Unauthorized: Admin Pusat hanya dapat mengakses Central Warehouse");
  }
  throw new Error("Unauthorized: role tidak dapat mengakses stock opname cabang ini");
}

/**
 * A physical count is a finite, non-negative number of stock units — a fraction
 * included. Kg and ml ingredients cannot be counted in whole units, and the SO
 * sheet is a snapshot of `inventory.quantity`, which has been `real` since
 * 0016, so requiring an integer here only guaranteed a crash at trigger time.
 *
 * Rejects NaN/Infinity (a half-typed "23," on the count input) and negatives,
 * and returns the value rounded to the precision the count sheet displays.
 */
function normalizePhysicalCount(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("Stok fisik tidak valid: harus angka non-negatif");
  }
  return roundQuantity(value);
}

/**
 * Today as a Jakarta-local `YYYY-MM-DD` string — the same format as
 * `stockOpnames.date`. Used by the realize guard to refuse future-dated
 * opnames (the trigger form accepts any date).
 */
function jakartaToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export interface GetInventoryData {
  branchId?: string;
  search?: string;
  category?: "Fresh" | "Dry" | "Packaging" | null;
  skuType?: "RM" | "SFG" | "FG" | null;
  locationType?: "Central" | "Outlet" | null; // ID18
  /**
   * Read the branch's actual stock records instead of its catalog.
   *
   * `isBranchVisible` says what a branch COUNTS, not what it HOLDS (ADR 0023),
   * so the two are independent facts and only the list should read the flag.
   * Availability surfaces — POS sellability and the waste modal today — set
   * this, because hiding held stock makes a stocked item unsellable: reading
   * the catalog here turned a 300-pcs "Sendok Makan" into a HABIS menu card
   * while the Kartu Stok showed the balance.
   */
  includeNonCatalog?: boolean;
  page?: number;
  limit?: number;
  sortBy?: string;
  sortOrder?: "asc" | "desc";
  negative?: boolean;
}

export const getInventory = createServerFn({ method: "GET" })
  .validator((data: GetInventoryData) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return getInventoryCore(user, data);
  });

/**
 * `getInventory` minus the session lookup — the ADR 0015 read-path core seam,
 * extracted so a test can drive which scope a reader gets.
 */
export async function getInventoryCore(user: AppUser, data: GetInventoryData) {
  // Always use the provided branchId for filtering
  // For branch_admin, override with their assigned branch
  let branchFilter = data.branchId;
  if (user.role === "branch_admin" && user.branchId) {
    branchFilter = user.branchId;
  }

  // Ensure pg_trgm is available for similarity(); ignore if the DB user lacks CREATE privilege
  // (the fallback ILIKE path below will keep search usable).
  try {
    await db.execute(sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
  } catch {
    // ignore - will fallback to ILIKE-only search if similarity() is missing
  }

  const buildSearchCondition = (term: string) =>
    fuzzySearch([ingredients.name, ingredients.code], term);
  const buildFallbackSearchCondition = (term: string) =>
    sql`(${ilike(ingredients.name, `%${term}%`)} OR ${ilike(ingredients.code, `%${term}%`)})`;

  // Outlet branches' list shows the branch (outlet) catalog — same rule as
  // the ingredient master (getIngredients). Central warehouse and management
  // views keep everything. Availability readers opt out via
  // `includeNonCatalog`: holding stock is a fact about the shelf, while the
  // opname counts only what the branch catalog names (ADR 0037).
  const branchCatalogCondition = data.includeNonCatalog
    ? undefined
    : or(ne(branches.type, "Outlet"), eq(ingredients.isBranchVisible, true));

  let useFallback = false;
  const conditions = [
    branchFilter ? eq(inventory.branchId, branchFilter) : undefined,
    data.search ? buildSearchCondition(data.search) : undefined,
    data.category ? eq(ingredients.category, data.category) : undefined,
    data.skuType ? eq(ingredients.skuType, data.skuType) : undefined,
    data.locationType ? eq(branches.type, data.locationType) : undefined, // ID18
    data.negative ? sql`${inventory.quantity} <= 0` : undefined,
    branchCatalogCondition,
  ];
  let where = and(...conditions.filter(Boolean));

  // Get total count — retry with ILIKE-only if pg_trgm/similarity() is unavailable
  let totalResult: { total: number } | undefined;
  try {
    [totalResult] = await db
      .select({ total: count() })
      .from(inventory)
      .leftJoin(ingredients, eq(inventory.ingredientId, ingredients.id))
      .leftJoin(branches, eq(inventory.branchId, branches.id))
      .where(where);
  } catch (e) {
    // SAFETY: caught value is unknown, narrow to Error to read message for pg_trgm fallback
    const msg = String((e as Error)?.message ?? e);
    if (data.search && (msg.includes("similarity") || msg.includes("pg_trgm"))) {
      useFallback = true;
      const fallbackConditions = [
        branchFilter ? eq(inventory.branchId, branchFilter) : undefined,
        data.search ? buildFallbackSearchCondition(data.search) : undefined,
        data.category ? eq(ingredients.category, data.category) : undefined,
        data.skuType ? eq(ingredients.skuType, data.skuType) : undefined,
        data.locationType ? eq(branches.type, data.locationType) : undefined,
        data.negative ? sql`${inventory.quantity} <= 0` : undefined,
        branchCatalogCondition,
      ];
      where = and(...fallbackConditions.filter(Boolean));
      [totalResult] = await db
        .select({ total: count() })
        .from(inventory)
        .leftJoin(ingredients, eq(inventory.ingredientId, ingredients.id))
        .leftJoin(branches, eq(inventory.branchId, branches.id))
        .where(where);
    } else {
      throw e;
    }
  }

  const total = totalResult?.total ?? 0;
  const limit = data.limit ? Math.min(data.limit, 1000) : 50;
  const offset = (data.page ?? 0) * limit;

  const orderByExpr = data.search
    ? useFallback
      ? asc(ingredients.name)
      : fuzzyRank([ingredients.name, ingredients.code], data.search)
    : (() => {
        const dir = data.sortOrder === "desc" ? desc : asc;
        switch (data.sortBy) {
          case "ingredientCode":
            return dir(ingredients.code);
          case "ingredientName":
            return dir(ingredients.name);
          case "ingredientSkuType":
            return dir(ingredients.skuType);
          case "ingredientCategory":
            return dir(ingredients.category);
          case "quantity":
            return dir(inventory.quantity);
          case "branchName":
            return dir(branches.name);
          default:
            return asc(ingredients.name);
        }
      })();

  let result;
  try {
    result = await db
      .select({
        id: inventory.id,
        branchId: inventory.branchId,
        ingredientId: inventory.ingredientId,
        quantity: inventory.quantity,
        lastUpdated: inventory.lastUpdated,
        ingredientName: ingredients.name,
        ingredientCode: ingredients.code,
        ingredientCategory: ingredients.category,
        ingredientSkuType: ingredients.skuType,
        purchaseUnit: ingredients.purchaseUnit,
        stockUnit: ingredients.stockUnit,
        branchName: branches.name,
      })
      .from(inventory)
      .leftJoin(ingredients, eq(inventory.ingredientId, ingredients.id))
      .leftJoin(branches, eq(inventory.branchId, branches.id))
      .where(where)
      .orderBy(orderByExpr)
      .limit(limit)
      .offset(offset);
  } catch (e) {
    // SAFETY: caught value is unknown, narrow to Error to read message for pg_trgm fallback
    const msg = String((e as Error)?.message ?? e);
    if (data.search && !useFallback && (msg.includes("similarity") || msg.includes("pg_trgm"))) {
      // Fallback already prepared for count; reuse ILIKE ranking (simple name order)
      result = await db
        .select({
          id: inventory.id,
          branchId: inventory.branchId,
          ingredientId: inventory.ingredientId,
          quantity: inventory.quantity,
          lastUpdated: inventory.lastUpdated,
          ingredientName: ingredients.name,
          ingredientCode: ingredients.code,
          ingredientCategory: ingredients.category,
          ingredientSkuType: ingredients.skuType,
          purchaseUnit: ingredients.purchaseUnit,
          stockUnit: ingredients.stockUnit,
          branchName: branches.name,
        })
        .from(inventory)
        .leftJoin(ingredients, eq(inventory.ingredientId, ingredients.id))
        .leftJoin(branches, eq(inventory.branchId, branches.id))
        .where(where)
        .orderBy(asc(ingredients.name))
        .limit(limit)
        .offset(offset);
    } else {
      throw e;
    }
  }

  return { data: result, total };
}

/**
 * ADR 0013 — predicate matching ledger rows written by Waste BOM entries: the
 * row's reference is a waste entry with ingredientId set and a
 * `Waste BOM <recipe>` notes tag. When `bomRecipeName` is given, the tag must
 * match that recipe exactly (or `Waste BOM <recipe> - <notes>`), so "Iced Tea"
 * never catches "Iced Tea Latte".
 */
export function wasteBomLedgerFilter(bomRecipeName: string | null): SQL {
  const conditions = [
    // reference is text, waste_entries.id is uuid — cast the uuid side to text
    // so rows with non-UUID references (YIELD-*, PROD-*) don't break the scan.
    sql`we.id::text = ${stockLedger.reference}`,
    sql`we.ingredient_id IS NOT NULL`,
    sql`we.notes LIKE 'Waste BOM %'`,
  ];
  if (bomRecipeName) {
    conditions.push(
      sql`(we.notes = ${`Waste BOM ${bomRecipeName}`} OR we.notes LIKE ${`Waste BOM ${bomRecipeName} - %`})`,
    );
  }
  return sql`EXISTS (SELECT 1 FROM waste_entries we WHERE ${sql.join(conditions, sql` AND `)})`;
}

/** Query data accepted by `getStockLedger` — shared by the server-fn validator
 *  and its user-parameterized core so the two entry points stay in lockstep
 *  (ADR 0015). */
export interface GetStockLedgerData {
  branchId?: string;
  ingredientId?: string;
  recipeId?: string;
  reference?: string;
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  /**
   * Jakarta-local `HH:MM` lower bound (inclusive), applied on top of
   * `dateFrom`. Both are required together — a clock time with no date is
   * ambiguous, so a lone `timeFrom` is ignored.
   *
   * Needed because an outlet closes overnight: a date range alone cannot
   * isolate the hours around a physical stock count when the ledger has a ~12h
   * no-activity gap in the middle of it (Royal Plaza rice audit, 2026-10-04/05).
   */
  timeFrom?: string;
  /** Jakarta-local `HH:MM` upper bound (inclusive); requires `dateTo`. */
  timeTo?: string;
  page?: number;
  limit?: number;
  /** Sort key: createdAt (default) or type (IN/OUT grouping). */
  sortBy?: string;
  /** Sort direction: desc (default) or asc. */
  sortDir?: string;
  /** ADR 0013: only ledger rows written by Waste BOM entries. */
  wasteBomOnly?: boolean;
  /** ADR 0013: Waste BOM rows scoped to one recipe (implies wasteBomOnly). */
  wasteBomRecipeId?: string;
}

export const getStockLedger = createServerFn({ method: "GET" })
  .validator((data: GetStockLedgerData) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return getStockLedgerCore(user, data);
  });

/**
 * `getStockLedger` minus the session lookup — the ADR 0015 core seam.
 *
 * ADR 0015 rule 4 kept read-only GET endpoints core-less because no test drove
 * them; the Kartu Stok pagination-determinism test now does (a vitest process
 * has no Start request context, so `requireAuth()` can't run there). Same
 * contract as every other core: the former handler body verbatim — inline
 * guards and error messages unchanged — taking an explicit `AppUser`.
 */
export async function getStockLedgerCore(user: AppUser, data: GetStockLedgerData) {
  // Kartu Stok is branch-scoped for Branch Admin. Never trust a client-supplied
  // branchId, and do not allow an omitted filter to become a global read.
  let effectiveBranchId = user.role === "branch_admin" ? user.branchId : data.branchId;
  if (user.role === "branch_admin" && !effectiveBranchId) {
    throw new Error("Branch Admin tidak memiliki cabang");
  }

  // Area managers only read their assigned branches (mirrors getStockOpnames).
  // A client-supplied branchId outside that set is ignored rather than honored,
  // so the inArray scope below always applies.
  let assignedBranchIds: string[] | undefined;
  if (user.role === "area_manager") {
    const assigned = await db
      .select({ branchId: areaManagerBranches.branchId })
      .from(areaManagerBranches)
      .where(eq(areaManagerBranches.userId, user.id));
    assignedBranchIds = assigned.map((a) => a.branchId);
    if (assignedBranchIds.length === 0) {
      return { data: [], total: 0 };
    }
    if (effectiveBranchId && !assignedBranchIds.includes(effectiveBranchId)) {
      effectiveBranchId = undefined;
    }
  }

  // Waste BOM ledger rows carry ingredientId (recipeId null); the recipe
  // context lives in the linked waste entry's notes tag — "Waste BOM <recipe>"
  // exactly, or "Waste BOM <recipe> - <user notes>". Resolve the recipe name
  // once so the tag match is exact rather than a fuzzy prefix ("Iced Tea"
  // must not catch "Iced Tea Latte").
  let bomRecipeName: string | null = null;
  if (data.wasteBomRecipeId) {
    const [bomRecipe] = await db
      .select({ name: recipes.name })
      .from(recipes)
      .where(eq(recipes.id, data.wasteBomRecipeId))
      .limit(1);
    if (!bomRecipe) return { data: [], total: 0 };
    bomRecipeName = bomRecipe.name;
  }

  // POS movements use the order id as the ledger reference; joining orders
  // lets the Kartu Stok surface the cashier's Kode Order (ojol) and the
  // channel so the reference is auditable without leaving the page.
  // reference is text while orders.id is uuid — Postgres has no text = uuid
  // operator, so the join must cast the uuid side to text.
  const orderRefJoin = eq(stockLedger.reference, sql`${orders.id}::text`);
  // Mutasi movements use the transfer id as the ledger reference, so the same
  // trick names the OTHER side of the movement: the sender's "… dikirim" row
  // can say which branch received it, and the receiver's "… diterima" row
  // where it came from. Two aliases of `branches` because a transfer has both
  // ends at once; the CASE picks whichever end is not this row's branch.
  // `scm_transfers.id` is the primary key, so each join matches at most one
  // row and neither the page nor the count can fan out.
  const mutasiFromBranch = alias(branches, "mutasi_from_branch");
  const mutasiToBranch = alias(branches, "mutasi_to_branch");
  const transferRefJoin = eq(stockLedger.reference, sql`${scmTransfers.id}::text`);
  // The other end of the movement, exactly as the Keterangan cell renders it:
  // the sender's row names the receiver, the receiver's row names the sender.
  // Shared by the select and the search filter so the page can never show text
  // that typing it cannot find (or match text it does not show).
  const counterpartBranchName = sql<
    string | null
  >`CASE WHEN ${stockLedger.branchId} = ${scmTransfers.fromBranchId} THEN ${mutasiToBranch.name} ELSE ${mutasiFromBranch.name} END`;

  // Build the filter list once so the page query and the pagination count
  // stay consistent. fuzzySearch references ingredients/recipes/orders and the
  // Mutasi branch aliases, so any query using it must carry the same left
  // joins as the page query.
  const ledgerFilters = and(
    effectiveBranchId ? eq(stockLedger.branchId, effectiveBranchId) : undefined,
    assignedBranchIds ? inArray(stockLedger.branchId, assignedBranchIds) : undefined,
    data.ingredientId ? eq(stockLedger.ingredientId, data.ingredientId) : undefined,
    data.recipeId ? eq(stockLedger.recipeId, data.recipeId) : undefined,
    data.reference ? eq(stockLedger.reference, data.reference) : undefined,
    // Date range filter (Jakarta local dates, matching finance.ts): the UI
    // sends YYYY-MM-DD strings. stockLedger.createdAt is a NAIVE timestamp
    // storing UTC wall-clock time (see schema.ts), so it must be converted
    // UTC -> Jakarta before comparing to the local date — comparing directly
    // against a Jakarta-anchored boundary shifts the window by 7 hours and
    // makes the "today" preset return nothing for movements before 14:00 WIB.
    data.dateFrom
      ? sql`DATE((${stockLedger.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${data.dateFrom}`
      : undefined,
    data.dateTo
      ? sql`DATE((${stockLedger.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${data.dateTo}`
      : undefined,
    // Time-of-day window, on the same Jakarta-local clock as the date bounds
    // above. Each bound needs its date, otherwise `TO_CHAR` would match the
    // same clock time on every day in the range — filtering to "10:00" would
    // return an hour of movements from every date at once, which is not what
    // anyone means by a time filter.
    data.dateFrom && data.timeFrom
      ? sql`TO_CHAR((${stockLedger.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta', 'HH24:MI') >= ${data.timeFrom}`
      : undefined,
    data.dateTo && data.timeTo
      ? sql`TO_CHAR((${stockLedger.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta', 'HH24:MI') <= ${data.timeTo}`
      : undefined,
    data.search
      ? fuzzySearch(
          [
            ingredients.name,
            recipes.name,
            stockLedger.reference,
            stockLedger.notes,
            orders.orderCode,
            // The counterpart branch is rendered in the Keterangan cell, so it
            // has to be searchable too — otherwise the page shows a branch name
            // that typing it cannot find.
            counterpartBranchName,
          ],
          data.search,
        )
      : undefined,
    data.wasteBomOnly || data.wasteBomRecipeId ? wasteBomLedgerFilter(bomRecipeName) : undefined,
  );

  const result = await db
    .select({
      id: stockLedger.id,
      branchId: stockLedger.branchId,
      ingredientId: stockLedger.ingredientId,
      recipeId: stockLedger.recipeId,
      type: stockLedger.type,
      quantity: stockLedger.quantity,
      balance: stockLedger.balance,
      reference: stockLedger.reference,
      notes: stockLedger.notes,
      createdAt: stockLedger.createdAt,
      ingredientName: ingredients.name,
      recipeName: recipes.name,
      stockUnit: ingredients.stockUnit,
      branchName: branches.name,
      orderCode: orders.orderCode,
      orderChannel: orders.channel,
      // NULL for every non-Mutasi row (the reference matches no transfer).
      counterpartBranchName,
    })
    .from(stockLedger)
    .leftJoin(ingredients, eq(stockLedger.ingredientId, ingredients.id))
    .leftJoin(recipes, eq(stockLedger.recipeId, recipes.id))
    .leftJoin(branches, eq(stockLedger.branchId, branches.id))
    .leftJoin(orders, orderRefJoin)
    .leftJoin(scmTransfers, transferRefJoin)
    .leftJoin(mutasiFromBranch, eq(scmTransfers.fromBranchId, mutasiFromBranch.id))
    .leftJoin(mutasiToBranch, eq(scmTransfers.toBranchId, mutasiToBranch.id))
    .where(ledgerFilters)
    .orderBy(
      // type sort groups IN/OUT together; time is the tiebreaker so each
      // group stays chronological. Default remains newest-first by time.
      //
      // `id` is the final, unique tiebreaker: createdAt is `defaultNow()`,
      // i.e. a *transaction* timestamp, so every row written in one
      // transaction (POS order lines, stock-opname adjustments, yield, waste
      // BOM) shares an identical createdAt — and Postgres orders ties
      // arbitrarily. Under LIMIT/OFFSET that let the same row land on two
      // pages (or be skipped entirely): the "item on page 5 also on page 1"
      // bug. id is unique, so page boundaries are deterministic and stay put
      // while new rows are inserted.
      ...(data.sortBy === "type"
        ? [
            data.sortDir === "asc" ? asc(stockLedger.type) : desc(stockLedger.type),
            desc(stockLedger.createdAt),
            desc(stockLedger.id),
          ]
        : [
            data.sortDir === "asc" ? asc(stockLedger.createdAt) : desc(stockLedger.createdAt),
            data.sortDir === "asc" ? asc(stockLedger.id) : desc(stockLedger.id),
          ]),
    )
    .limit(data.limit ?? 50)
    .offset((data.page ?? 0) * (data.limit ?? 50));

  // Total row count under the same filters, so the client can compute the
  // real page count for pagination (sales-data.ts pattern). Same left joins as
  // the page query: fuzzySearch now reads the Mutasi branch aliases too, and
  // every join is on a unique key, so the count cannot fan out.
  const [totalRow] = await db
    .select({ count: count() })
    .from(stockLedger)
    .leftJoin(ingredients, eq(stockLedger.ingredientId, ingredients.id))
    .leftJoin(recipes, eq(stockLedger.recipeId, recipes.id))
    .leftJoin(orders, orderRefJoin)
    .leftJoin(scmTransfers, transferRefJoin)
    .leftJoin(mutasiFromBranch, eq(scmTransfers.fromBranchId, mutasiFromBranch.id))
    .leftJoin(mutasiToBranch, eq(scmTransfers.toBranchId, mutasiToBranch.id))
    .where(ledgerFilters);

  return { data: result, total: totalRow?.count ?? 0 };
}

export const triggerStockOpname = createServerFn({ method: "POST" })
  .validator((data: { branchId: string; date: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    await requireRole("super_admin", "admin_pusat", "area_manager", "branch_admin");
    return triggerStockOpnameCore(user, data);
  });

/** The business logic behind `triggerStockOpname`, parameterized by an
 *  explicit user so it can be driven directly (e.g. from integration tests).
 *  Mirrors the wrapper's `requireRole(...)` guard so wrong-role actors are
 *  rejected even when called without the HTTP session. */
export async function triggerStockOpnameCore(
  user: AppUser,
  data: { branchId: string; date: string },
) {
  await requireOpenPeriod(user);

  if (!["super_admin", "admin_pusat", "area_manager", "branch_admin"].includes(user.role)) {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | admin_pusat | area_manager | branch_admin)`,
    );
  }

  // Branch admin can only trigger for their own branch
  if (user.role === "branch_admin" && user.branchId && data.branchId !== user.branchId) {
    throw new Error("Branch Admin hanya bisa trigger SO untuk cabang sendiri");
  }

  // The item list is the branch CATALOG, read from `ingredients` — not the
  // stock records. A stock record is created only by a movement (sale,
  // delivery, transfer-in, waste, yield), so an item a branch is responsible
  // for but never received had no record and never reached the count sheet:
  // 29-33 catalog items per outlet were silently missing. LEFT JOIN `inventory`
  // keeps the catalog complete and reads the quantity when a record exists
  // (`coalesce(..., 0)` for items that have never been stocked here).
  //
  // Outlet SOs only carry the branch (outlet) catalog (isBranchVisible = true);
  // central-warehouse SOs include everything. Deleted ingredients are
  // tombstoned from the master and never appear in an SO (mirrors getIngredients).
  const [branch] = await db
    .select({ type: branches.type })
    .from(branches)
    .where(eq(branches.id, data.branchId))
    .limit(1);
  const isOutlet = branch?.type === "Outlet";

  // The count sheet is the branch catalog, from the ONE shared definition
  // (`branch-catalog.ts`): for an Outlet the flag gate AND the
  // `ingredient_branches` allow-list, for a Central branch nothing at all.
  // Stock the branch happens to hold outside its catalog is excluded by a HARD
  // guard (ADR 0037) — it cannot be counted, approved or realized here. A
  // movement may still create that stock; the write-side warnings report it
  // without refusing a legitimate delivery or adjustment.
  const branchCatalog = branchCatalogClause({ branchId: data.branchId, isOutlet });

  const invItems = await db
    .select({
      ingredientId: ingredients.id,
      quantity: inventory.quantity,
    })
    .from(ingredients)
    .leftJoin(
      inventory,
      and(eq(inventory.ingredientId, ingredients.id), eq(inventory.branchId, data.branchId)),
    )
    .where(and(eq(ingredients.countable, true), ne(ingredients.status, "Deleted"), branchCatalog))
    // Stable order so the count sheet (and the multi-row INSERT) is
    // reproducible instead of whatever order Postgres returned the join in.
    .orderBy(ingredients.name);

  // Create the SO header and ALL items atomically in one transaction with a
  // single multi-row INSERT. A per-item loop over 50+ sequential round-trips
  // has died mid-way on the Supabase pooler, leaving truncated SOs (e.g. 35
  // of 57 items) with no trigger log — the transaction + bulk insert makes a
  // partial SO impossible.
  //
  // Wrapped so a failed statement reaches the UI as a sentence about the SO
  // rather than as Drizzle's message, which is the whole SQL statement plus
  // every bound parameter. That leak is what a branch admin saw as
  // "Gagal trigger SO — invalid input syntax for type integer" when this table
  // was still `integer` (migration 0058).
  let so: typeof stockOpnames.$inferSelect;
  try {
    so = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(stockOpnames)
        .values({
          branchId: data.branchId,
          date: data.date,
          triggeredBy: user.id,
          // Nothing is counted yet. `submittedBy` is NOT NULL, so it starts as
          // the triggerer and is overwritten on the first submit.
          submittedBy: user.id,
          status: "Triggered",
        })
        .returning();

      // Create SO items with system stock
      if (invItems.length > 0) {
        await tx.insert(stockOpnameItems).values(
          invItems.map((item) => ({
            stockOpnameId: created.id,
            ingredientId: item.ingredientId,
            // Rounded off the float32 residue `inventory.quantity` can carry
            // (23.499999), so the count sheet and the variance it computes are
            // readable instead of showing 6-decimal noise. A catalog item with
            // no stock record at this branch has no row to read — the branch
            // holds none of it, so the snapshot starts at 0 and the counter
            // writes the real number they find on the shelf.
            systemStock: roundQuantity(item.quantity ?? 0),
            physicalStock: 0,
            variance: 0,
          })),
        );
      }

      return created;
    });
  } catch (err) {
    if (!(err instanceof DrizzleQueryError)) throw err;
    throw new Error(`Gagal memulai stock opname: ${describeDbError(err)}`);
  }

  await logSystemAction(
    user,
    "Trigger Stock Opname",
    `Stock opname "${so.id}" dimulai untuk cabang ${data.branchId} oleh ${user.name}`,
  );
  await logAudit(user, "stockOpnames", so.id, "CREATE", undefined, so);

  return so;
}

export const getStockOpnames = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();

    let branchFilter = data.branchId;
    if (user.role === "branch_admin" && user.branchId) {
      branchFilter = user.branchId;
    } else if (user.role === "admin_pusat") {
      // Admin pusat sees only Central Warehouse (multi-Central safe).
      const centralBranch = await getCentralWarehouse(db);
      branchFilter = centralBranch?.id;
    } else if (user.role === "area_manager") {
      // Area manager sees only assigned branches
      const assigned = await db
        .select({ branchId: areaManagerBranches.branchId })
        .from(areaManagerBranches)
        .where(eq(areaManagerBranches.userId, user.id));
      const assignedIds = assigned.map((a) => a.branchId);
      if (assignedIds.length === 0) {
        return [];
      }
      branchFilter = assignedIds[0];
      // Use inArray if multiple branches assigned
      const result = await db
        .select({
          id: stockOpnames.id,
          branchId: stockOpnames.branchId,
          date: stockOpnames.date,
          status: stockOpnames.status,
          triggeredBy: stockOpnames.triggeredBy,
          submittedBy: stockOpnames.submittedBy,
          approvedBy: stockOpnames.approvedBy,
          createdAt: stockOpnames.createdAt,
          branchName: branches.name,
        })
        .from(stockOpnames)
        .leftJoin(branches, eq(stockOpnames.branchId, branches.id))
        .where(
          and(
            // Soft-deleted opnames never appear in the list (tombstone pattern).
            isNull(stockOpnames.deletedAt),
            inArray(stockOpnames.branchId, assignedIds),
          ),
        )
        .orderBy(desc(stockOpnames.createdAt));

      return result;
    }

    const result = await db
      .select({
        id: stockOpnames.id,
        branchId: stockOpnames.branchId,
        date: stockOpnames.date,
        status: stockOpnames.status,
        triggeredBy: stockOpnames.triggeredBy,
        submittedBy: stockOpnames.submittedBy,
        approvedBy: stockOpnames.approvedBy,
        createdAt: stockOpnames.createdAt,
        branchName: branches.name,
      })
      .from(stockOpnames)
      .leftJoin(branches, eq(stockOpnames.branchId, branches.id))
      .where(
        and(
          // Soft-deleted opnames never appear in the list (tombstone pattern).
          isNull(stockOpnames.deletedAt),
          branchFilter ? eq(stockOpnames.branchId, branchFilter) : undefined,
        ),
      )
      .orderBy(desc(stockOpnames.createdAt));

    return result;
  });

export const getStockOpnameDetail = createServerFn({ method: "GET" })
  .validator((data: { id: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return getStockOpnameDetailCore(user, data);
  });

/** The business logic behind `getStockOpnameDetail`, parameterized by an
 *  explicit user so the snapshot contract can be driven directly.
 *
 *  ADR 0015 keeps read-only endpoints uncored by default; this is the
 *  documented exception — a read-path contract worth pinning (ADR 0015 rule 4,
 *  `getStockLedgerCore` precedent): the detail page must show the opname as it
 *  was triggered, untouched by later master-data changes. */
export async function getStockOpnameDetailCore(user: AppUser, data: { id: string }) {
  const [so] = await db.select().from(stockOpnames).where(eq(stockOpnames.id, data.id)).limit(1);

  if (!so) return null;

  // Branch access check
  if (user.role === "branch_admin" && user.branchId && so.branchId !== user.branchId) {
    throw new Error("Unauthorized: you can only view Stock Opnames for your branch");
  }

  // Fetch branch name (displayed on the detail page).
  const [branch] = await db
    .select({ name: branches.name })
    .from(branches)
    .where(eq(branches.id, so.branchId))
    .limit(1);

  // The opname stores a snapshot of quantities, but its SCOPE is a hard guard,
  // not a snapshot: every read and write path resolves the visible lines
  // through `stockOpnameCatalogItemIds` (ADR 0037). An ingredient flagged off
  // or unlinked from an Outlet after the trigger therefore disappears from the
  // detail, the printout, the approval preview and realize together, so a line
  // the user cannot see can never move stock.
  //
  // Ordered by name so a 60-90 line count sheet is stable across requests
  // (the raw join order is not).
  const items = await db
    .select({
      id: stockOpnameItems.id,
      ingredientId: stockOpnameItems.ingredientId,
      systemStock: stockOpnameItems.systemStock,
      physicalStock: stockOpnameItems.physicalStock,
      variance: stockOpnameItems.variance,
      variancePercentage: stockOpnameItems.variancePercentage,
      investigationNote: stockOpnameItems.investigationNote,
      countedAt: stockOpnameItems.countedAt,
      ingredientName: ingredients.name,
      ingredientCode: ingredients.code,
      ingredientCategory: ingredients.category,
      isNasi: ingredients.isNasi,
    })
    .from(stockOpnameItems)
    .leftJoin(ingredients, eq(stockOpnameItems.ingredientId, ingredients.id))
    .where(eq(stockOpnameItems.stockOpnameId, data.id))
    .orderBy(ingredients.name);

  const allowed = await stockOpnameCatalogItemIds(data.id, so.branchId);
  const lines = items.filter((i) => allowed.has(i.id));

  // Access check for admin_pusat - can only view Central Warehouse SOs
  if (user.role === "admin_pusat") {
    const centralBranch = await getCentralWarehouse(db);
    if (centralBranch && so.branchId !== centralBranch.id) {
      throw new Error("Unauthorized: Admin Pusat can only view Central Warehouse Stock Opnames");
    }
  }

  // For blind roles, strip system stock
  const isBlind = user.role === "branch_admin" || user.role === "admin_pusat";

  // Current inventory for the counted lines. Needed twice below: the drift
  // report and the pre-realize change preview. Both mirror realize's rule
  // ("snapshot variance applied to the live balance"), so they must read the
  // same quantity — the snapshot alone goes stale as soon as stock moves.
  const currentByIngredient = new Map<string, number>();
  if (!isBlind && !so.realizedAt) {
    const countedIds = lines.filter((i) => i.countedAt !== null).map((i) => i.ingredientId);
    if (countedIds.length > 0) {
      const currentInv = await db
        .select({
          ingredientId: inventory.ingredientId,
          quantity: inventory.quantity,
        })
        .from(inventory)
        .where(
          and(eq(inventory.branchId, so.branchId), inArray(inventory.ingredientId, countedIds)),
        );
      for (const r of currentInv) currentByIngredient.set(r.ingredientId, r.quantity);
    }
  }

  // Snapshot drift: counted items whose current inventory no longer matches
  // the systemStock snapshot taken at trigger time. Realize applies the
  // snapshot VARIANCE to the current quantity, so the drift report tells the
  // approver how far the live books have moved since the count. Approvers only:
  // for blind roles this would leak system stock, and they cannot approve anyway.
  type DriftRow = {
    ingredientName: string;
    systemStock: number;
    currentQuantity: number;
  };
  let drift: DriftRow[] = [];
  if (currentByIngredient.size > 0) {
    drift = lines
      .filter((i) => {
        // Nasi is virtual: its own balance is not a stock baseline, so a
        // snapshot/current difference is not drift to report.
        if (i.isNasi || i.countedAt === null) return false;
        const current = currentByIngredient.get(i.ingredientId);
        return current !== undefined && current !== i.systemStock;
      })
      .map((i) => ({
        ingredientName: i.ingredientName ?? i.ingredientId,
        systemStock: i.systemStock,
        currentQuantity: currentByIngredient.get(i.ingredientId) ?? 0,
      }));
  }

  // Change summary ("Ringkasan Perubahan"). Before realize it previews what
  // realize *will* apply: counted items whose count differs from current
  // stock. After realize it reports what actually changed: the ledger rows
  // this SO wrote (reference `SO:<soId>` — approve writes none, ADR 0021).
  // Blind roles get neither — old/new quantities would leak system stock.
  //
  // The split keys on `realizedAt`, not status: approval is review-only and
  // writes no ledger row, so an Approved-but-unrealized SO still has to show
  // the preview (it used to lose the whole block at approval).
  //
  // Nasi is a count-only item: realize never changes its own balance, so it
  // must never appear in this balance summary (the conversion card explains
  // the raw-ingredient deduction instead).
  //
  // A non-25th SO is a note and will never apply. It still gets a summary —
  // the counter needs the plus/minus list — but measured against the trigger
  // snapshot (system → physical) and labelled as a note, never promising a
  // new live balance that realize will not write.
  type SummaryRow = {
    ingredientName: string;
    oldQuantity: number;
    newQuantity: number;
    delta: number;
    applied: boolean;
  };
  const soIsMonthly = Number.parseInt(so.date.slice(8, 10), 10) === 25;
  const nasiIngredientIds = new Set(items.filter((i) => i.isNasi).map((i) => i.ingredientId));
  let summary: SummaryRow[] = [];
  if (!isBlind) {
    if (so.realizedAt) {
      const ledgerRows = await db
        .select({
          ingredientId: stockLedger.ingredientId,
          type: stockLedger.type,
          quantity: stockLedger.quantity,
          balance: stockLedger.balance,
          ingredientName: ingredients.name,
        })
        .from(stockLedger)
        .leftJoin(ingredients, eq(stockLedger.ingredientId, ingredients.id))
        .where(
          and(
            eq(stockLedger.branchId, so.branchId),
            or(eq(stockLedger.reference, data.id), eq(stockLedger.reference, `SO:${data.id}`)),
          ),
        )
        .orderBy(asc(stockLedger.createdAt), asc(stockLedger.id));
      summary = ledgerRows
        .filter((r) => !r.ingredientId || !nasiIngredientIds.has(r.ingredientId))
        .map((r) => {
          const delta = r.type === "IN" ? r.quantity : -r.quantity;
          return {
            ingredientName: r.ingredientName ?? r.ingredientId ?? "",
            oldQuantity: r.balance - delta,
            newQuantity: r.balance,
            delta,
            applied: true,
          };
        });
    } else {
      // 25th: preview what realize will apply — the count's variance added to
      // the live balance (clamped at 0), not the absolute counted value.
      // Showing snapshot → physical here would promise a "new quantity" that
      // realize deliberately does not set once stock has moved.
      //
      // Note-only: show the count against its snapshot. Nothing will be
      // applied, so the honest comparison is what was counted vs what the
      // system believed then.
      summary = lines
        .filter((i) => !i.isNasi && i.countedAt !== null && i.variance !== 0)
        .map((i) => {
          const oldQuantity = soIsMonthly
            ? (currentByIngredient.get(i.ingredientId) ?? i.systemStock)
            : i.systemStock;
          const newQuantity = soIsMonthly ? Math.max(0, oldQuantity + i.variance) : i.physicalStock;
          return {
            ingredientName: i.ingredientName ?? i.ingredientId,
            oldQuantity,
            newQuantity,
            delta: newQuantity - oldQuantity,
            applied: false,
          };
        });
    }
  }

  return {
    ...so,
    branchName: branch?.name ?? so.branchId,
    items: isBlind
      ? lines.map((i) => ({
          ...i,
          systemStock: 0,
          variance: 0,
        }))
      : lines,
    isBlind,
    summary,
    drift,
    countedCount: lines.filter((i) => i.countedAt !== null).length,
    totalCount: lines.length,
  };
}

export const submitStockOpname = createServerFn({ method: "POST" })
  .validator((data: { soId: string; items: { itemId: string; physicalStock: number }[] }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return submitStockOpnameCore(user, data);
  });

export async function submitStockOpnameCore(
  user: AppUser,
  data: { soId: string; items: { itemId: string; physicalStock: number }[] },
) {
  await requireOpenPeriod(user);

  if (!["branch_admin", "super_admin", "area_manager"].includes(user.role)) {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: branch_admin | super_admin | area_manager)`,
    );
  }

  const [oldSo] = await db
    .select()
    .from(stockOpnames)
    .where(eq(stockOpnames.id, data.soId))
    .limit(1);

  if (!oldSo) throw new Error("Stock opname not found");
  if (oldSo.deletedAt) throw new Error("Stock opname sudah dihapus");
  await assertStockOpnameBranchAccess(user, oldSo.branchId);

  // Triggered/Submitted/Under Investigation can (re)save counts. The lifecycle
  // also owns the Submitted self-edge, so a recount after investigation is a
  // real transition rather than an ad-hoc status assignment.
  const newStatus = stockOpnameLifecycle.assert(
    oldSo.status,
    "submit",
    `Stock opname berstatus ${oldSo.status} tidak dapat di-submit`,
  );

  // Partial opname: only the items the counter actually filled are sent.
  // Unfilled items keep countedAt NULL and their stock is left unchanged on
  // approve — but a filled field must be a valid non-negative count.
  // Validated up front so a bad payload aborts with zero side effects.
  const counts = new Map(
    data.items.map((item) => [item.itemId, normalizePhysicalCount(item.physicalStock)]),
  );
  // Hard guard: a client cannot submit a count for a line the branch catalog
  // does not name, even if an older sheet still carries it.
  const allowed = await stockOpnameCatalogItemIds(data.soId, oldSo.branchId);
  const items = data.items.filter((item) => allowed.has(item.itemId));

  await db.transaction(async (tx) => {
    // Claim the header first: two simultaneous submits then serialise, and the
    // loser reports a processed sheet instead of writing counts under a status
    // transition it did not own.
    const [claimed] = await tx
      .update(stockOpnames)
      .set({ status: newStatus, submittedBy: user.id })
      .where(and(eq(stockOpnames.id, data.soId), eq(stockOpnames.status, oldSo.status)))
      .returning();
    if (!claimed) throw new Error("Stock opname sudah diproses oleh pengguna lain");

    for (const item of items) {
      const [soItem] = await tx
        .select()
        .from(stockOpnameItems)
        .where(eq(stockOpnameItems.id, item.itemId))
        .limit(1);

      if (!soItem) continue;

      const physicalStock = counts.get(item.itemId) ?? 0;
      const variance = physicalStock - soItem.systemStock;
      const variancePercentage =
        soItem.systemStock > 0
          ? Number(((Math.abs(variance) / soItem.systemStock) * 100).toFixed(2))
          : 0;

      await tx
        .update(stockOpnameItems)
        .set({
          physicalStock,
          variance,
          variancePercentage: String(variancePercentage),
          // Explicitly entering a value marks the item counted — even 0 — so a
          // legitimate all-zero count is distinguishable from never-filled rows.
          countedAt: new Date(),
        })
        .where(eq(stockOpnameItems.id, item.itemId));
    }
  });

  await logSystemAction(
    user,
    "Submit Stock Opname",
    `Stock opname "${data.soId}" disubmit oleh ${user.name}`,
  );
  await logAudit(user, "stockOpnames", data.soId, "STATUS_CHANGE", oldSo, {
    ...oldSo,
    status: newStatus,
  });

  return { success: true, status: newStatus, counted: items.length };
}

export const markStockOpnameInvestigation = createServerFn({ method: "POST" })
  .validator((data: { soId: string; investigationNote?: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    await requireRole("super_admin", "area_manager");
    return markStockOpnameInvestigationCore(user, data);
  });

export async function markStockOpnameInvestigationCore(
  user: AppUser,
  data: { soId: string; investigationNote?: string },
) {
  await requireOpenPeriod(user);

  if (user.role !== "super_admin" && user.role !== "area_manager") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | area_manager)`,
    );
  }

  const [so] = await db.select().from(stockOpnames).where(eq(stockOpnames.id, data.soId)).limit(1);

  if (!so) throw new Error("Stock opname not found");
  if (so.deletedAt) throw new Error("Stock opname sudah dihapus");
  await assertStockOpnameBranchAccess(user, so.branchId);

  const newStatus = stockOpnameLifecycle.assert(
    so.status,
    "investigate",
    "Stock opname is not in Submitted status",
  );
  const oldSo = { ...so };

  const [claimed] = await db
    .update(stockOpnames)
    .set({
      status: newStatus,
      investigationNote: data.investigationNote || null,
    })
    .where(and(eq(stockOpnames.id, data.soId), eq(stockOpnames.status, "Submitted")))
    .returning();
  if (!claimed) throw new Error("Stock opname sudah diproses oleh pengguna lain");

  await logSystemAction(
    user,
    "Mark SO Investigation",
    `Stock opname "${data.soId}" ditandai Under Investigation oleh ${user.name}`,
  );
  await logAudit(user, "stockOpnames", data.soId, "STATUS_CHANGE", oldSo, {
    ...oldSo,
    status: newStatus,
    investigationNote: data.investigationNote,
  });

  // Notify branch admin
  await db.insert(systemNotifications).values({
    userId: so.submittedBy,
    title: "SO Under Investigation",
    message: `Stock opname memerlukan hitung ulang. ${data.investigationNote ? "Catatan: " + data.investigationNote : ""}`,
    type: "warning",
  });

  return { success: true };
}

export const approveStockOpname = createServerFn({ method: "POST" })
  .validator((data: { soId: string; investigationNote?: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    await requireRole("super_admin", "area_manager");
    return approveStockOpnameCore(user, data);
  });

export async function approveStockOpnameCore(
  user: AppUser,
  data: { soId: string; investigationNote?: string },
) {
  await requireOpenPeriod(user);

  if (user.role !== "super_admin" && user.role !== "area_manager") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | area_manager)`,
    );
  }

  // Get the SO
  const [so] = await db.select().from(stockOpnames).where(eq(stockOpnames.id, data.soId)).limit(1);

  if (!so) throw new Error("Stock opname not found");
  if (so.deletedAt) throw new Error("Stock opname sudah dihapus");
  await assertStockOpnameBranchAccess(user, so.branchId);

  // State guard: approval only proceeds from a sheet that was submitted or is
  // being investigated. Triggered is allowed through so the blank-count guard
  // below can explain the real problem ("nothing counted yet") instead of a
  // status message; an uncounted sheet can never reach Approved.
  if (so.status === "Approved") {
    throw new Error("Stock opname sudah di-approve");
  }
  if (so.status === "Realized") {
    throw new Error("Stock Opname sudah di-realize");
  }
  const approvedStatus = stockOpnameLifecycle.assert(
    so.status,
    "approve",
    "Stock opname harus berstatus Submitted atau Under Investigation untuk di-approve",
  );

  const oldSo = { ...so };

  const allItems = await db
    .select()
    .from(stockOpnameItems)
    .where(eq(stockOpnameItems.stockOpnameId, data.soId));
  // Hard guard: a line outside the branch catalog is invisible to this SO and
  // is never signed off or realized, even when it was written by an older
  // trigger before the ingredient was flagged out.
  const allowed = await stockOpnameCatalogItemIds(data.soId, so.branchId);
  const items = allItems.filter((i) => allowed.has(i.id));

  // Blank-submit guard (FRD §4.3 pattern 1): never approve an SO where no
  // field was ever filled — approving one would be a no-op at best. countedAt
  // (not physicalStock === 0) is the source of truth for "was filled", so an
  // explicit all-zero count still approves.
  const countedItems = items.filter((i) => i.countedAt !== null);
  if (items.length > 0 && countedItems.length === 0) {
    throw new Error(
      "Belum ada stok fisik yang diisi. Simpan opname (submit) terlebih dahulu sebelum approve.",
    );
  }

  // Preview of what this approval signs off: only counted items change;
  // uncounted items keep their stock exactly as-is (partial opname). The
  // values are applied by realize — never by this function (ADR 0021).
  const changes: {
    ingredientId: string;
    ingredientName: string;
    systemStock: number;
    oldQuantity: number;
    newQuantity: number;
    delta: number;
  }[] = [];

  // Nasi is a count-only item. Realize converts the counted portions to raw
  // ingredients and never moves a Nasi balance, so it must not appear in the
  // balance preview/drift — showing a fake Nasi old → new was the source of the
  // misleading "7.096 → 0" row.
  const nasiIngredientIds = new Set(
    (
      await db
        .select({ ingredientId: ingredients.id })
        .from(ingredients)
        .where(eq(ingredients.isNasi, true))
    ).map((r) => r.ingredientId),
  );
  const balanceItems = countedItems.filter((i) => !nasiIngredientIds.has(i.ingredientId));

  // Current inventory for all counted balance items, fetched once — used both
  // for the drift report below and as the preview baseline in the loop that follows.
  const countedIngredientIds = balanceItems.map((i) => i.ingredientId);
  const currentInventory =
    countedIngredientIds.length > 0
      ? await db
          .select({
            ingredientId: inventory.ingredientId,
            quantity: inventory.quantity,
          })
          .from(inventory)
          .where(
            and(
              eq(inventory.branchId, so.branchId),
              inArray(inventory.ingredientId, countedIngredientIds),
            ),
          )
      : [];
  const inventoryByIngredient = new Map(currentInventory.map((r) => [r.ingredientId, r]));

  // Snapshot drift at approve time: counted items whose current inventory no
  // longer matches the trigger-time snapshot. The preview below is measured
  // against current inventory, so report the real "from" value in the summary
  // the approver sees — the SO table's Stok Sistem column may be stale.
  const drift = balanceItems
    .map((item) => {
      const invRow = inventoryByIngredient.get(item.ingredientId);
      return invRow && invRow.quantity !== item.systemStock
        ? {
            ingredientId: item.ingredientId,
            ingredientName: "",
            systemStock: item.systemStock,
            currentQuantity: invRow.quantity,
          }
        : null;
    })
    .filter((d): d is NonNullable<typeof d> => d !== null);

  // ADR 0021: approve is a REVIEW step only. It writes no inventory change and
  // no ledger row — realize is the only step that moves stock, and only for an
  // SO dated the 25th. The loop below stays as the preview the approver signs
  // off on, mirroring exactly what realize will apply: the variance the count
  // found (`physicalStock - systemStock`) added to the CURRENT balance, so
  // movements recorded after the count are not reverted. Rows are not created
  // here — a preview must not have side effects.
  for (const item of balanceItems) {
    const invRow = inventoryByIngredient.get(item.ingredientId);
    const oldQuantity = invRow?.quantity ?? 0;
    const variance = item.physicalStock - item.systemStock;
    const newQuantity = Math.max(0, oldQuantity + variance);

    changes.push({
      ingredientId: item.ingredientId,
      ingredientName: "",
      systemStock: item.systemStock,
      oldQuantity,
      newQuantity,
      delta: newQuantity - oldQuantity,
    });
  }

  const [claimedSo] = await db
    .update(stockOpnames)
    .set({
      status: approvedStatus,
      approvedBy: user.id,
      investigationNote: data.investigationNote || null,
    })
    .where(and(eq(stockOpnames.id, data.soId), eq(stockOpnames.status, so.status)))
    .returning();
  if (!claimedSo) {
    throw new Error("Stock opname sudah diproses oleh pengguna lain — muat ulang halaman");
  }

  // Resolve ingredient names for the change summary returned to the caller.
  const namedIds = [
    ...new Set([...changes.map((c) => c.ingredientId), ...drift.map((d) => d.ingredientId)]),
  ];
  if (namedIds.length > 0) {
    const named = await db
      .select({ id: ingredients.id, name: ingredients.name })
      .from(ingredients)
      .where(inArray(ingredients.id, namedIds));
    const nameById = new Map(named.map((n) => [n.id, n.name]));
    for (const c of changes) {
      c.ingredientName = nameById.get(c.ingredientId) ?? c.ingredientId;
    }
    for (const d of drift) {
      d.ingredientName = nameById.get(d.ingredientId) ?? d.ingredientId;
    }
  }

  // Notify the branch admin who submitted the SO. Approve no longer moves
  // stock (ADR 0021) — and for a non-25th opname it never will, so the message
  // must not promise a realize that will be refused.
  const soIsMonthly = Number.parseInt(so.date.slice(8, 10), 10) === 25;
  await db.insert(systemNotifications).values({
    userId: so.submittedBy,
    title: "Stock Opname Approved",
    message: soIsMonthly
      ? `Stock opname cabang telah disetujui oleh ${user.name}${data.investigationNote ? ". Catatan: " + data.investigationNote : ""}. Stok belum berubah — perubahan diterapkan saat Realize (opname tanggal 25).`
      : `Stock opname cabang ${so.date} telah disetujui oleh ${user.name}${data.investigationNote ? ". Catatan: " + data.investigationNote : ""}. Opname di luar tanggal 25 hanya catatan — stok tidak berubah.`,
    type: "info",
  });

  // Also notify area managers if there was significant variance. Only lines
  // inside the branch catalog count — the hard guard applies to reports too.
  const soItems = await db
    .select()
    .from(stockOpnameItems)
    .where(eq(stockOpnameItems.stockOpnameId, data.soId));
  const highVariance = soItems.filter((i) => {
    // Nasi is count-only; its "variance" is the conversion quantity, not a
    // stock discrepancy, so it must not raise a variance alert.
    if (!allowed.has(i.id) || nasiIngredientIds.has(i.ingredientId)) return false;
    const pct = i.variancePercentage ? Number(i.variancePercentage) : 0;
    return pct > 3;
  });
  if (highVariance.length > 0) {
    const ams = await db
      .select({ userId: areaManagerBranches.userId })
      .from(areaManagerBranches)
      .where(eq(areaManagerBranches.branchId, so.branchId));
    for (const am of ams) {
      await db.insert(systemNotifications).values({
        userId: am.userId,
        title: "⚠️ Variance SO Signifikan",
        message: `${highVariance.length} item memiliki variance > 3% pada SO ${data.soId.slice(0, 8)}`,
        type: "alert",
      });
    }
  }

  await logSystemAction(
    user,
    "Approve Stock Opname",
    `Stock opname "${data.soId}" diapprove oleh ${user.name}`,
  );
  await logAudit(user, "stockOpnames", data.soId, "STATUS_CHANGE", oldSo, {
    ...oldSo,
    status: approvedStatus,
    approvedBy: user.id,
  });

  return {
    success: true as const,
    /** What this approval changed, one entry per counted item. Uncounted
     *  items are omitted — their stock was left untouched. */
    changes,
    /** Counted items whose inventory had moved since the trigger snapshot —
     *  their delta was measured against currentQuantity, not systemStock. */
    drift,
    counted: countedItems.length,
    skipped: items.length - countedItems.length,
  };
}

export const updateStockOpnameCounts = createServerFn({ method: "POST" })
  .validator((data: { soId: string; items: { itemId: string; physicalStock: number }[] }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();
    await requireRole("branch_admin", "super_admin", "area_manager");
    return updateStockOpnameCountsCore(user, data);
  });

export async function updateStockOpnameCountsCore(
  user: AppUser,
  data: { soId: string; items: { itemId: string; physicalStock: number }[] },
) {
  await requireOpenPeriod(user);

  if (!["branch_admin", "super_admin", "area_manager"].includes(user.role)) {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: branch_admin | super_admin | area_manager)`,
    );
  }

  const [so] = await db.select().from(stockOpnames).where(eq(stockOpnames.id, data.soId)).limit(1);

  if (!so) throw new Error("Stock opname not found");
  if (so.deletedAt) throw new Error("Stock opname sudah dihapus");
  await assertStockOpnameBranchAccess(user, so.branchId);
  if (so.status !== "Under Investigation") {
    throw new Error("Stock opname is not under investigation");
  }

  const oldSo = { ...so };
  const counts = new Map(
    data.items.map((item) => [item.itemId, normalizePhysicalCount(item.physicalStock)]),
  );
  // Hard guard: recounting cannot write a line outside the branch catalog.
  const allowed = await stockOpnameCatalogItemIds(data.soId, so.branchId);
  const items = data.items.filter((item) => allowed.has(item.itemId));

  await db.transaction(async (tx) => {
    // Lock the header so a recount cannot interleave with submit/approve.
    const [locked] = await tx
      .select()
      .from(stockOpnames)
      .where(eq(stockOpnames.id, data.soId))
      .for("update")
      .limit(1);
    if (!locked || locked.status !== "Under Investigation") {
      throw new Error("Stock opname sudah diproses oleh pengguna lain — muat ulang halaman");
    }

    for (const item of items) {
      const [soItem] = await tx
        .select()
        .from(stockOpnameItems)
        .where(eq(stockOpnameItems.id, item.itemId))
        .limit(1);

      if (!soItem) continue;

      const physicalStock = counts.get(item.itemId) ?? 0;
      const variance = physicalStock - soItem.systemStock;
      const variancePercentage =
        soItem.systemStock > 0
          ? Number(((Math.abs(variance) / soItem.systemStock) * 100).toFixed(2))
          : 0;

      await tx
        .update(stockOpnameItems)
        .set({
          physicalStock,
          variance,
          variancePercentage: String(variancePercentage),
          countedAt: new Date(),
        })
        .where(eq(stockOpnameItems.id, item.itemId));
    }
  });

  await logSystemAction(
    user,
    "Update SO Counts",
    `Branch Admin updated counts for SO ${data.soId}`,
  );
  await logAudit(user, "stockOpnames", data.soId, "UPDATE", oldSo, {
    ...oldSo,
    items: data.items,
  });

  return { success: true };
}

export const getAssignedBranchIds = createServerFn({ method: "GET" }).handler(async () => {
  const user = await requireAuth();

  if (user.role === "area_manager") {
    const assigned = await db
      .select({ branchId: areaManagerBranches.branchId })
      .from(areaManagerBranches)
      .where(eq(areaManagerBranches.userId, user.id));
    return assigned.map((a) => a.branchId);
  }

  return [];
});

// ID12: Realize Stock Opname
// Applies SO results to live inventory on the 25th of the month
export const realizeStockOpname = createServerFn({ method: "POST" })
  .validator((data: { soId: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "admin_pusat");
    return realizeStockOpnameCore(user, data);
  });

export async function realizeStockOpnameCore(user: AppUser, data: { soId: string }) {
  await requireOpenPeriod(user);

  if (user.role !== "super_admin" && user.role !== "admin_pusat") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | admin_pusat)`,
    );
  }

  // The SO is loaded first: the rule below is about the OPNAME's own date, so
  // a missing SO must still report "not found" rather than a date error.
  const [so] = await db.select().from(stockOpnames).where(eq(stockOpnames.id, data.soId)).limit(1);

  if (!so) {
    throw new Error("Stock Opname tidak ditemukan");
  }
  if (so.deletedAt) throw new Error("Stock opname sudah dihapus");
  await assertStockOpnameBranchAccess(user, so.branchId);

  // Realized is terminal. Check it before the Approved guard so a second
  // realize reports "already realized", not "approve it first".
  if (so.status === "Realized" || so.realizedAt) {
    throw new Error("Stock Opname sudah di-realize sebelumnya");
  }

  // ADR 0021: ONLY the opname dated the 25th moves stock. Every other opname is
  // a note — it can be counted, submitted, investigated, and approved, but it
  // never changes inventory. This replaces the old `today.getDate() !== 25`
  // wall-clock check, which both applied mid-month opnames that happened to be
  // realized on the 25th and blocked 25th-dated opnames realized later.
  const soDay = Number.parseInt(so.date.slice(8, 10), 10);
  if (soDay !== 25) {
    throw new Error(
      `Hanya stock opname tanggal 25 yang mengubah stok — opname tanggal ${so.date} hanya catatan`,
    );
  }
  // The opname's date identifies its monthly CYCLE, not a deadline. A branch
  // may count continuously and realize the month's 25th opname any day within
  // that month (e.g. count through the month, realize on the 10th). Only a
  // FUTURE cycle's opname is refused — realizing November's opname in October
  // would apply a count of a cycle that has not started.
  const soCycle = so.date.slice(0, 7); // YYYY-MM
  const currentCycle = jakartaToday().slice(0, 7);
  if (soCycle > currentCycle) {
    throw new Error(
      `Stock opname periode ${soCycle} belum bisa di-realize — periode ini ${currentCycle}`,
    );
  }

  const realizedStatus = stockOpnameLifecycle.assert(
    so.status,
    "realize",
    "Stock Opname harus di-approve terlebih dahulu",
  );

  // Hard guard: lines outside the branch catalog are never applied, even when
  // an older sheet counted them before the ingredient was flagged out. This is
  // the same set the detail, approval and print paths use, so nothing invisible
  // can move stock.
  const allowed = await stockOpnameCatalogItemIds(data.soId, so.branchId);

  // Import Nasi conversion
  const { calculateNasiConversion } = await import("./nasi-conversion");
  const { ingredients: ingredientsTable } = await import("#/db/schema");

  // `quantity` is a float32 column, so a stored count can read back as
  // 0.30000001192092896; ledger notes are for humans, so trim the noise.
  const forNote = (n: number) => Number(n.toFixed(4));

  // One transaction claims the sheet and applies every movement. Before this,
  // two concurrent Realize clicks both read Approved, both applied the
  // variance, and both marked it Realized — the same stock was corrected
  // twice. The conditional claim below is the single writer.
  const outcome = await db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(stockOpnames)
      .set({
        status: realizedStatus,
        realizedAt: new Date(),
        realizedBy: user.id,
      })
      .where(
        and(
          eq(stockOpnames.id, data.soId),
          eq(stockOpnames.status, so.status),
          isNull(stockOpnames.realizedAt),
        ),
      )
      .returning();
    if (!claimed) throw new Error("Stock Opname sudah di-realize sebelumnya");

    // 3. Get SO items with ingredient info
    const allItems = await tx
      .select({
        id: stockOpnameItems.id,
        ingredientId: stockOpnameItems.ingredientId,
        systemStock: stockOpnameItems.systemStock,
        physicalStock: stockOpnameItems.physicalStock,
        countedAt: stockOpnameItems.countedAt,
        isNasi: ingredients.isNasi,
        ingredientName: ingredients.name,
      })
      .from(stockOpnameItems)
      .innerJoin(ingredients, eq(stockOpnameItems.ingredientId, ingredients.id))
      .where(eq(stockOpnameItems.stockOpnameId, data.soId));

    // Partial opname: only counted items are realized — uncounted items keep
    // their current stock untouched. Out-of-catalog lines are skipped by the
    // hard guard, even if they carry a count from an older sheet.
    const items = allItems.filter((i) => i.countedAt !== null && allowed.has(i.id));

    // 4. For each counted item, apply the VARIANCE the count found — not the
    // counted absolute. `systemStock` is the trigger-time snapshot, so
    // `physicalStock - systemStock` is the discrepancy the count discovered.
    // Adding that variance to the CURRENT quantity preserves everything recorded
    // after the count (sales, waste, deliveries), so realizing a 25th-dated
    // opname on the 28th no longer rewinds the books to the 25th and silently
    // erases three days of stock-out. The result is clamped at zero: a variance
    // larger than the remaining stock must not push inventory negative.
    for (const item of items) {
      const variance = item.physicalStock - item.systemStock;

      // Nasi is a count-only (virtual) item: it has no real stock balance of
      // its own. The count is the number of cooked-rice portions still on hand,
      // and the raw ingredients for those portions were never recorded as
      // production, so realize converts the FULL counted portions to raw
      // ingredients and deducts them. A count of zero means every portion was
      // sold and its raw ingredients were already deducted by the recipe BOM.
      if (item.isNasi) {
        const nasiPortions = item.physicalStock;
        if (nasiPortions <= 0) continue;
        const conversions = calculateNasiConversion(nasiPortions);

        for (const conv of conversions) {
          // Find the raw ingredient by name
          const [rawIngredient] = await tx
            .select({ id: ingredientsTable.id })
            .from(ingredientsTable)
            .where(eq(ingredientsTable.name, conv.ingredientName))
            .limit(1);

          if (!rawIngredient) continue;

          // Same loud-missing-row policy as the normal path below.
          const inv = await ensureInventoryRow(tx, so.branchId, rawIngredient.id);
          // Nasi was made from raw ingredients, so subtract them
          const rawAmount = conv.totalAmount;
          // Clamp to what is actually there, and record the *applied* amount —
          // the old code wrote `rawAmount` to the ledger while inventory only
          // lost `min(stock, rawAmount)`, so the ledger overstated the
          // movement whenever stock was short.
          const applied = Math.min(inv.quantity, rawAmount);
          const newQty = inv.quantity - applied;

          await tx
            .update(inventory)
            .set({ quantity: newQty, lastUpdated: new Date() })
            .where(eq(inventory.id, inv.id));

          if (applied > 0) {
            await tx.insert(stockLedger).values({
              branchId: so.branchId,
              ingredientId: rawIngredient.id,
              type: "OUT",
              quantity: applied,
              balance: newQty,
              reference: `SO:${data.soId}`,
              notes: `SO Realization: Nasi ${forNote(nasiPortions)} porsi → ${conv.ingredientName} -${forNote(applied)}${conv.unit}`,
            });
          }
        }
        // Skip the normal inventory adjustment for Nasi
        continue;
      }

      // Normal items: apply the snapshot variance to the live balance.
      // (row created at 0 when missing — never skip the correction silently)
      const inv = await ensureInventoryRow(tx, so.branchId, item.ingredientId);
      const oldQty = inv.quantity;
      const newQty = Math.max(0, oldQty + variance);
      const delta = newQty - oldQty;

      // Update inventory
      await tx
        .update(inventory)
        .set({
          quantity: newQty,
          lastUpdated: new Date(),
        })
        .where(eq(inventory.id, inv.id));

      // Create stock ledger entry for the adjustment
      if (delta !== 0) {
        await tx.insert(stockLedger).values({
          branchId: so.branchId,
          ingredientId: item.ingredientId,
          type: delta > 0 ? "IN" : "OUT",
          quantity: Math.abs(delta),
          balance: newQty,
          reference: `SO:${data.soId}`,
          notes: `SO Realization: selisih ${forNote(variance)} (sistem ${forNote(item.systemStock)} → fisik ${forNote(item.physicalStock)}), stok ${forNote(oldQty)} → ${forNote(newQty)}`,
        });
      }
    }

    return { adjusted: items.length, skipped: allItems.length - items.length };
  });

  // 5. Log the action
  await logSystemAction(
    user,
    "Realize SO",
    `Stock Opname ${data.soId} realized by ${user.name}. Inventory adjusted for ${outcome.adjusted} of ${outcome.adjusted + outcome.skipped} items (partial opname: uncounted items unchanged).`,
  );

  return {
    success: true,
    itemsAdjusted: outcome.adjusted,
    itemsSkipped: outcome.skipped,
  };
}

/**
 * Printable stock-opname sheet (A4 landscape, HTML + browser print).
 *
 * A plain async function rather than a server function, so `/api/print/stock-opname`
 * can serve it as a GET document the print window *navigates* to — see
 * `buildFinancePrintHtml` in `finance.ts` for why printing must not depend on
 * an RPC surviving first. `printStockOpname` below stays for tabs that were
 * loaded before that switch.
 */
export async function buildStockOpnamePrintHtml(soId: string): Promise<string> {
  const user = await requireAuth();

  const [so] = await db.select().from(stockOpnames).where(eq(stockOpnames.id, soId)).limit(1);
  if (!so) throw new Error("Stock Opname not found");

  // Branch access check (mirrors getStockOpnameDetail)
  if (user.role === "branch_admin" && user.branchId && so.branchId !== user.branchId) {
    throw new Error("Unauthorized: you can only print Stock Opnames for your branch");
  }
  if (user.role === "admin_pusat") {
    const centralBranch = await getCentralWarehouse(db);
    if (centralBranch && so.branchId !== centralBranch.id) {
      throw new Error("Unauthorized: Admin Pusat can only print Central Warehouse Stock Opnames");
    }
  }

  const [branch] = await db.select().from(branches).where(eq(branches.id, so.branchId)).limit(1);

  // The printed sheet shows exactly the lines the hard guard lets the detail
  // view and realize see: lines outside the current branch catalog are absent
  // from all three. LEFT JOIN (not INNER) so a hard-deleted ingredient does not
  // break the query; the catalog check decides whether its line survives.
  // Same order as the detail page.
  const items = await db
    .select({
      id: stockOpnameItems.id,
      ingredientName: ingredients.name,
      ingredientCode: ingredients.code,
      systemStock: stockOpnameItems.systemStock,
      physicalStock: stockOpnameItems.physicalStock,
      variance: stockOpnameItems.variance,
      countedAt: stockOpnameItems.countedAt,
      isNasi: ingredients.isNasi,
    })
    .from(stockOpnameItems)
    .leftJoin(ingredients, eq(stockOpnameItems.ingredientId, ingredients.id))
    .where(eq(stockOpnameItems.stockOpnameId, soId))
    .orderBy(ingredients.name);

  const allowed = await stockOpnameCatalogItemIds(soId, so.branchId);
  const lines = items.filter((it) => allowed.has(it.id));

  // Blind SO: branch admins (and admin pusat on the central warehouse) must
  // not see system stock or variance — same rule as getStockOpnameDetail.
  const isBlind = user.role === "branch_admin" || user.role === "admin_pusat";

  // Uncounted items are printed as "—": partial opname means an unfilled
  // field was never counted, not that stock was counted as 0.
  const rows = lines
    .map(
      (it, idx) => `
        <tr>
          <td style="text-align:center;">${idx + 1}</td>
          <td>${escapeHtml(it.ingredientCode ?? "")}</td>
          <td>${escapeHtml(it.ingredientName ?? "")}${it.isNasi ? " (hitung saja)" : ""}</td>
          ${
            isBlind
              ? `<td style="text-align:right;">${it.countedAt ? formatQuantity(it.physicalStock) : "—"}</td>`
              : `<td style="text-align:right;">${it.isNasi ? "—" : formatQuantity(it.systemStock)}</td>
          <td style="text-align:right;">${it.countedAt ? formatQuantity(it.physicalStock) : "—"}</td>
          <td style="text-align:right;">${it.isNasi ? "—" : it.countedAt ? `${it.variance > 0 ? "+" : ""}${formatQuantity(it.variance)}` : "—"}</td>`
          }
        </tr>`,
    )
    .join("");

  const statusLabel =
    so.status === "Approved"
      ? "Disetujui"
      : so.status === "Realized"
        ? "Sudah Realize"
        : so.status === "Under Investigation"
          ? "Investigasi"
          : so.status;

  const body = `
<div class="header-flex">
  <div>
    <div class="title">Laporan Stock Opname</div>
    <div class="subtitle">${escapeHtml(branch?.name ?? "")} (${escapeHtml(branch?.code ?? "")})${isBlind ? " — Blind SO (Stok Sistem Tidak Ditampilkan)" : ""}</div>
  </div>
  <div class="meta">
    <div><strong>Tanggal:</strong> ${so.date}</div>
    <div><strong>Status:</strong> ${statusLabel}</div>
    <div><strong>Dibuat:</strong> ${new Date(so.createdAt).toLocaleDateString("id-ID", { timeZone: "Asia/Jakarta" })}</div>
  </div>
</div>
<table>
<thead><tr>
  <th style="width:40pt;">No</th>
  <th style="width:80pt;">Kode</th>
  <th>Nama Bahan</th>
  ${
    isBlind
      ? `<th style="width:80pt;text-align:right;">Stok Fisik</th>`
      : `<th style="width:80pt;text-align:right;">Stok Sistem</th>
  <th style="width:80pt;text-align:right;">Stok Fisik</th>
  <th style="width:80pt;text-align:right;">Selisih</th>`
  }
</tr></thead>
<tbody>${rows}</tbody>
</table>
<div class="signature">
  <div><p>Pencatat,</p><div class="line">( &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; )</div></div>
  <div><p>Mengetahui,</p><div class="line">( &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; )</div></div>
  <div><p>Menyetujui,</p><div class="line">( &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; &nbsp; )</div></div>
</div>`;

  return buildPrintHtml(`Stock Opname ${branch?.name ?? ""}`, body, "landscape");
}

/**
 * Server-function wrapper over `buildStockOpnamePrintHtml`.
 *
 * Nothing in the app calls it any more — Cetak PDF navigates to
 * `/api/print/stock-opname`. It stays registered so a tab that was already open
 * when the print document moved can still print.
 */
export const printStockOpname = createServerFn({ method: "GET" })
  .validator((data: { soId: string }) => data)
  .handler(async ({ data }) => ({ html: await buildStockOpnamePrintHtml(data.soId) }));

// Manual stock adjustment (batch) — adjust stock across one or many branches in
// one atomic action. Each line is a signed IN/OUT; the whole batch shares a
// single `reference` (one adjustment event, many ledger rows) and one reason,
// and is applied to every selected branch.
// Roles: Super Admin (any branch), Admin Pusat (Central branches only), Area
// Manager (assigned branches only) — see `assertAdjustmentBranchScope`.
// Does NOT touch ingredients.averageCost (the global COGS basis). A line for an
// ingredient the branch has never stocked is auto-created on IN; OUT on a
// missing line is rejected so stock cannot be fabricated.
export const adjustBranchStockBatch = createServerFn({ method: "POST" })
  .validator(
    (data: {
      branchIds: string[];
      reason: string;
      items: { ingredientId: string; direction: "IN" | "OUT"; quantity: number }[];
    }) => data,
  )
  .handler(async ({ data }) => {
    const user = await requireRole(...STOCK_ADJUSTMENT_ROLES);
    await requireOpenPeriod(user);

    const branchIds = (data.branchIds ?? []).filter(Boolean);
    if (branchIds.length === 0) {
      throw new Error("Minimal satu cabang harus dipilih");
    }
    const centralBranchIds =
      user.role === "admin_pusat"
        ? (
            await db.select({ id: branches.id }).from(branches).where(eq(branches.type, "Central"))
          ).map((b) => b.id)
        : [];
    assertAdjustmentBranchScope(user, branchIds, centralBranchIds);
    const reason = (data.reason ?? "").trim();
    if (!reason) {
      throw new Error("Alasan penyesuaian wajib diisi");
    }
    if (!Array.isArray(data.items) || data.items.length === 0) {
      throw new Error("Minimal satu bahan harus dipilih");
    }

    const seen = new Set<string>();
    for (const it of data.items) {
      if (!it.ingredientId) {
        throw new Error("Setiap baris harus memilih bahan");
      }
      if (!Number.isFinite(it.quantity) || it.quantity <= 0) {
        throw new Error("Jumlah setiap baris harus lebih dari 0");
      }
      if (seen.has(it.ingredientId)) {
        throw new Error("Bahan duplikat dalam satu penyesuaian");
      }
      seen.add(it.ingredientId);
    }

    const reference = `ADJ-${Date.now().toString(36).toUpperCase()}${Math.random()
      .toString(36)
      .slice(2, 6)
      .toUpperCase()}`;

    const results: {
      inventoryId: string;
      branchId: string;
      ingredientId: string;
      oldQuantity: number;
      newQuantity: number;
      direction: "IN" | "OUT";
    }[] = [];

    await db.transaction(async (tx) => {
      for (const branchId of branchIds) {
        for (const it of data.items) {
          const signedDelta = it.direction === "IN" ? it.quantity : -it.quantity;

          const [existing] = await tx
            .select()
            .from(inventory)
            .where(
              and(eq(inventory.branchId, branchId), eq(inventory.ingredientId, it.ingredientId)),
            )
            .limit(1);

          let inventoryId: string;
          const oldQuantity = existing?.quantity ?? 0;

          if (existing) {
            inventoryId = existing.id;
          } else {
            if (it.direction === "OUT") {
              throw new Error(`Bahan belum ada di cabang ${branchId}; tidak dapat mengurangi`);
            }
            const [inserted] = await tx
              .insert(inventory)
              .values({
                branchId,
                ingredientId: it.ingredientId,
                quantity: 0,
              })
              .returning();
            inventoryId = inserted.id;
          }

          const newQuantity = oldQuantity + signedDelta;

          await tx
            .update(inventory)
            .set({ quantity: newQuantity, lastUpdated: new Date() })
            .where(eq(inventory.id, inventoryId));

          await tx.insert(stockLedger).values({
            branchId,
            ingredientId: it.ingredientId,
            type: it.direction,
            quantity: it.quantity,
            balance: newQuantity,
            reference,
            notes: reason,
          });

          results.push({
            inventoryId,
            branchId,
            ingredientId: it.ingredientId,
            oldQuantity,
            newQuantity,
            direction: it.direction,
          });
        }
      }
    });

    for (const r of results) {
      await logAudit(
        user,
        "inventory",
        r.inventoryId,
        "UPDATE",
        { quantity: r.oldQuantity },
        {
          quantity: r.newQuantity,
          direction: r.direction,
          reason,
          reference,
          branchId: r.branchId,
        },
      );
    }

    await logSystemAction(
      user,
      "Penyesuaian Stok Manual (Batch)",
      `${user.name} menyesuaikan ${data.items.length} bahan di ${branchIds.length} cabang (ref ${reference}). Alasan: ${reason}`,
    );

    return {
      success: true,
      reference,
      count: data.items.length,
      branchCount: branchIds.length,
      results,
    };
  });

// Super Admin "Clean Slate" — delete inventory rows (the items) for a single
// branch or for every branch, resetting stock to empty. This is destructive: it
// removes the rows entirely (not just zeroes quantity). stockLedger and
// ingredients.averageCost are intentionally left intact for audit/COGS. Pass
// `branchId: null` (or omit) to wipe ALL branches.
export const cleanSlateInventory = createServerFn({ method: "POST" })
  .validator((data: { branchId?: string | null; alsoLedger?: boolean }) => data)
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin");
    await requireOpenPeriod(user);
    const branchId = data.branchId || undefined;
    const alsoLedger = !!data.alsoLedger;
    const scopeCondition = branchId ? eq(inventory.branchId, branchId) : undefined;

    const [{ count: deleted } = { count: 0 }] = await db
      .select({ count: sql<number>`cast(count(*) as int)` })
      .from(inventory)
      .where(scopeCondition ?? sql`1=1`);

    await db.transaction(async (tx) => {
      if (branchId) {
        await tx.delete(inventory).where(eq(inventory.branchId, branchId));
      } else {
        await tx.delete(inventory);
      }
      if (alsoLedger) {
        if (branchId) {
          await tx.delete(stockLedger).where(eq(stockLedger.branchId, branchId));
        } else {
          await tx.delete(stockLedger);
        }
      }
    });

    await logSystemAction(
      user,
      "Clean Slate Inventori",
      `Super Admin ${user.name} menghapus seluruh baris inventori${
        branchId ? ` di cabang ${branchId}` : " (SEMUA cabang)"
      }. ${deleted} baris dihapus${alsoLedger ? "; stockLedger ikut dihapus" : ""}.`,
    );
    await logAudit(
      user,
      "inventory",
      branchId ?? "ALL",
      "DELETE",
      { deleted, alsoLedger },
      undefined,
    );

    return { success: true, deleted, alsoLedger, branchId: branchId ?? null };
  });

// ─── Soft Delete (admin housekeeping) ──────────────────────────────────
// Tombstones the opname (deleted_at = now). Its item rows, variance history
// and any realized stock adjustments stay intact — a hard delete would orphan
// them. Only the super_admin may tombstone.
export const softDeleteStockOpname = createServerFn({ method: "POST" })
  .validator((data: { stockOpnameId: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin");
    await requireOpenPeriod(user);

    const [existing] = await db
      .select()
      .from(stockOpnames)
      .where(eq(stockOpnames.id, data.stockOpnameId))
      .limit(1);
    if (!existing) throw new Error("Stock opname tidak ditemukan");
    if (existing.deletedAt) throw new Error("Stock opname sudah dihapus");

    const [updated] = await db
      .update(stockOpnames)
      .set({ deletedAt: new Date() })
      .where(eq(stockOpnames.id, data.stockOpnameId))
      .returning();

    await logSystemAction(
      user,
      "Delete Stock Opname",
      `Stock opname ${existing.id.slice(0, 8)} dihapus dari riwayat oleh ${user.name}`,
      "Warning",
    );
    await logAudit(user, "stockOpnames", data.stockOpnameId, "DELETE", existing, updated);

    return { success: true };
  });
