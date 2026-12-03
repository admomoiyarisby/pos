import { createServerFn } from "@tanstack/react-start";
import { db } from "#/lib/server/db";
import {
  manualRevenues,
  manualRevenueBrandBreakdowns,
  channelRevenues,
  operationalExpenses,
  orders,
  orderItems,
  recipes,
  categories,
  ingredients,
  orderItemModifiers,
  modifierRecipes,
  modifierGroups,
  modifiers,
  periodLogs,
  periodBalances,
  stockOpnames,
  scmInvoices,
  cancelRequests,
  inventory,
  systemNotifications,
  users,
  branches,
  wasteEntries,
  stockTransfers,
  deliveryNotes,
  dailyOverrides,
  shifts,
  shiftEdits,
  stockLedger,
  ORDER_CHANNEL_VALUES,
  ORDER_STATUS_VALUES,
} from "#/db/schema";
import {
  DrizzleQueryError,
  eq,
  and,
  gte,
  lte,
  sql,
  desc,
  isNotNull,
  isNull,
  inArray,
  ne,
} from "drizzle-orm";
import { isUniqueViolation } from "./db-errors";
import { periodLifecycle } from "#/lib/lifecycles";
import { z } from "zod";
import { requireAuth, requireRole } from "./auth";
import { scopedBranchCondition, scopedBranchIds } from "./branch-scope";
import { requireOpenPeriod } from "./period-lock";
import { USAGE_SOURCE_ORDER, usageSourceSql } from "./usage-source";
import type { UsageSource } from "./usage-source";
import type { AppUser } from "./auth";
import { resolvePersistedItemsIngredients, resolveRecipeUnitCosts } from "./ingredient-resolver";
import { logSystemAction, logAudit } from "./logging";
import { escapeHtml, formatRupiah } from "./html-utils";
import { buildDailyPnl, summarizePnl, type DailyPnl, type OrderAggregate } from "#/lib/finance-pnl";
import { allocateHpp, compareMenuCogs, type HppItemInput } from "#/lib/finance-hpp";
import type { MenuCogsLine, MenuCogsRow } from "#/lib/finance-hpp";
import { channelLabel as orderChannelLabel } from "#/lib/order-channels";
import { classifyExpenseCategory, type ExpenseBucket } from "#/lib/expense-categories";
import type { SalesStatusScope } from "#/lib/dashboard-range";
import type { OrderStatus } from "#/lib/order-lifecycle";

/**
 * Validate a `dateFrom`/`dateTo` pair of Jakarta-local ("YYYY-MM-DD") dates and
 * cap the inclusive range length.
 *
 * Both bounds must be strict `YYYY-MM-DD` calendar dates (no time component) —
 * anything else is a client bug or tampering. The day count is done with
 * Date.UTC on the parsed calendar components, so it is timezone-independent:
 * `new Date("YYYY-MM-DD")` would instead parse as UTC midnight and make the
 * diff depend on nothing but luck (and DST-free UTC still miscounts nothing
 * here, but a locale-shifted parse would). Rejected as errors:
 * malformed dates, dateTo < dateFrom, and ranges over `maxDays` inclusive days.
 *
 * Returns the validated bounds so handlers use exactly what was checked.
 */
interface ValidatedDateRange {
  dateFrom: string;
  dateTo: string;
}
function validateDateRange(dateFrom: string, dateTo: string, maxDays: number): ValidatedDateRange {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
  if (!dateOnly.test(dateFrom) || !dateOnly.test(dateTo)) {
    throw new Error("Format tanggal tidak valid (harus YYYY-MM-DD)");
  }
  const [fy, fm, fd] = dateFrom.split("-").map(Number);
  const [ty, tm, td] = dateTo.split("-").map(Number);
  // Calendar validity (rejects e.g. 2026-02-30) — roundtrip through Date.UTC.
  const fromUtc = Date.UTC(fy, fm - 1, fd);
  const toUtc = Date.UTC(ty, tm - 1, td);
  if (new Date(fromUtc).toISOString().slice(0, 10) !== dateFrom) {
    throw new Error("Tanggal awal tidak valid");
  }
  if (new Date(toUtc).toISOString().slice(0, 10) !== dateTo) {
    throw new Error("Tanggal akhir tidak valid");
  }
  if (toUtc < fromUtc) {
    throw new Error("Tanggal akhir tidak boleh sebelum tanggal awal");
  }
  const daysDiff = (toUtc - fromUtc) / (1000 * 60 * 60 * 24);
  if (daysDiff > maxDays) {
    throw new Error(`Maksimal rentang waktu ${maxDays} hari`);
  }
  return { dateFrom, dateTo };
}

/**
 * Period-level P&L summary (ADR 0017 definitions, ADR 0028 omzet basis).
 *
 * All order aggregates exclude Void (and soft-deleted) orders. Omzet is
 * payout-based: per channel/day it is the `channel_revenues` input when one
 * exists, otherwise Σ orders.netSales for that channel; channel-less legacy
 * adjustments are added on top. Manual revenue/expense entries stay memo-only
 * (ADR 0017) — they never enter omzet or Gross Profit. Gross Profit =
 * omzet − HPP; Operating Profit = Gross − opex.
 */
export interface FinanceSummary {
  /** Σ orders.totalAmount, non-void — the gross figure before discounts. */
  totalSales: number;
  totalMerchantDiscount: number;
  totalCogs: number;
  totalMdr: number;
  /** Σ orders.netSales, non-void — modelled POS net, kept for audit. */
  netSales: number;
  /** Reporting omzet (ADR 0028): Σ payout where input, else POS net. */
  omzet: number;
  /** Σ channel payout inputs in the period. */
  payout: number;
  /** Net signed day adjustments carried from legacy omzet overrides. */
  adjustment: number;
  /** Σ manual_revenues (no channel) — memo only, never in omzet (ADR 0017). */
  manualRevenue: number;
  orderCount: number;
  voidCount: number;
  voidAmount: number;
  manualExpenses: number;
  /** Omzet − HPP. Opex never touches this (ADR 0017 #4). */
  grossProfit: number;
  /** Gross Profit − opex. */
  operatingProfit: number;
}

export const getFinanceSummary = createServerFn({ method: "GET" })
  .validator(
    (data: { branchId?: string; dateFrom?: string; dateTo?: string; channel?: string }) => ({
      ...data,
      channel: z.enum(ORDER_CHANNEL_VALUES).optional().catch(undefined).parse(data.channel),
    }),
  )
  .handler(async ({ data }): Promise<FinanceSummary> => {
    const user = await requireRole("super_admin", "admin_pusat", "auditor");

    const branchCondition = await scopedBranchCondition(user, orders.branchId, data.branchId);
    const manualBranchCondition = await scopedBranchCondition(
      user,
      manualRevenues.branchId,
      data.branchId,
    );
    const expenseBranchCondition = await scopedBranchCondition(
      user,
      operationalExpenses.branchId,
      data.branchId,
    );
    const conditions = [];
    if (branchCondition) conditions.push(branchCondition);
    if (data.channel) conditions.push(eq(orders.channel, data.channel));

    if (data.dateFrom)
      conditions.push(
        sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${data.dateFrom}`,
      );
    if (data.dateTo)
      conditions.push(
        sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${data.dateTo}`,
      );

    // ADR 0017: Void orders are excluded from every aggregate; voids are
    // reported separately so the gap vs the POS journal stays explainable.
    const orderConditions = [...conditions, ne(orders.status, "Void"), isNull(orders.deletedAt)];
    const orderData = await db
      .select({
        totalSales: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
        totalMerchantDiscount: sql<number>`COALESCE(SUM(${orders.merchantDiscount}), 0)`,
        totalCogs: sql<number>`COALESCE(SUM(${orders.totalCogs}), 0)`,
        totalMdr: sql<number>`COALESCE(SUM(${orders.mdrFee}), 0)`,
        netSales: sql<number>`COALESCE(SUM(${orders.netSales}), 0)`,
        count: sql<number>`COUNT(*)`,
      })
      .from(orders)
      .where(and(...orderConditions));

    const voidData = await db
      .select({
        count: sql<number>`COUNT(*)`,
        amount: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
      })
      .from(orders)
      .where(and(...conditions, eq(orders.status, "Void"), isNull(orders.deletedAt)));

    // Manual revenue is memo-only (ADR 0017) — reported for reference, never
    // part of omzet or profit. Channel-filtered reports omit the no-channel
    // manual store, mirroring the ledger and the omzet breakdown.
    const manualRev = data.channel
      ? [{ total: 0 }]
      : await db
          .select({
            total: sql<number>`COALESCE(SUM(${manualRevenues.amount}), 0)`,
          })
          .from(manualRevenues)
          .where(
            and(
              manualBranchCondition,
              data.dateFrom ? gte(manualRevenues.date, data.dateFrom) : undefined,
              data.dateTo ? lte(manualRevenues.date, data.dateTo) : undefined,
            ),
          );

    const manualExp = await db
      .select({
        total: sql<number>`COALESCE(SUM(${operationalExpenses.amount}), 0)`,
      })
      .from(operationalExpenses)
      .where(
        and(
          expenseBranchCondition,
          data.dateFrom ? gte(operationalExpenses.date, data.dateFrom) : undefined,
          data.dateTo ? lte(operationalExpenses.date, data.dateTo) : undefined,
        ),
      );

    const toNum = (v: string | number | null | undefined): number => Number(v ?? 0);
    const totalSales = toNum(orderData[0]?.totalSales);
    const totalMerchantDiscount = toNum(orderData[0]?.totalMerchantDiscount);
    const totalCogs = toNum(orderData[0]?.totalCogs);
    const totalMdr = toNum(orderData[0]?.totalMdr);
    const netSales = toNum(orderData[0]?.netSales);
    const manualRevenueTotal = toNum(manualRev[0]?.total);
    const manualExpensesTotal = toNum(manualExp[0]?.total);
    // ADR 0028: omzet is payout-based (POS net only where a channel has no
    // input), plus the channel-less legacy adjustment.
    const pnl = summarizePnl(
      await getDailyPnlCore(user, {
        branchId: data.branchId,
        dateFrom: data.dateFrom,
        dateTo: data.dateTo,
        channel: data.channel,
      }),
    );
    const omzet = pnl.omzet;
    const grossProfit = pnl.grossProfit;
    return {
      totalSales,
      totalMerchantDiscount,
      totalCogs,
      totalMdr,
      netSales,
      omzet,
      payout: pnl.payout,
      adjustment: pnl.adjustment,
      manualRevenue: manualRevenueTotal,
      orderCount: toNum(orderData[0]?.count),
      voidCount: toNum(voidData[0]?.count),
      voidAmount: toNum(voidData[0]?.amount),
      manualExpenses: manualExpensesTotal,
      grossProfit,
      operatingProfit: grossProfit - manualExpensesTotal,
    };
  });

type OrderChannel = (typeof ORDER_CHANNEL_VALUES)[number];

export interface HppBreakdownRow {
  ingredientId: string;
  name: string;
  category: string;
  cost: number;
}

export interface HppBreakdown {
  rows: HppBreakdownRow[];
  /**
   * Σ orders.totalCogs for the day under the ledger's filter (ADR 0017: void
   * and soft-deleted orders excluded). This is the exact number shown in the
   * ledger's HPP cell.
   */
  totalCogs: number;
  /**
   * HPP no order line could claim: sales recorded without items (the manual
   * "Data Penjualan" form), plus lines whose composition carries no usable
   * cost. `rows` + this always equals `totalCogs`.
   */
  unallocated: number;
  /**
   * Per-menu reconciliation: the ledger's frozen HPP for the day next to the
   * same lines at today's ingredient prices. The per-ingredient rows above are
   * scaled to the frozen total, so they agree with it by construction and cannot
   * reveal a mispriced sale — this can, and it is what turns "this day looks
   * wrong" into "this menu was charged 30× its cost".
   */
  menus: MenuCogsRow[];
}

// Per-day HPP breakdown, reconciled with the ledger's HPP column.
//
// The ledger's HPP column reads orders.totalCogs — the COGS recorded at sale
// time (BOGO doubling, add-on modifiers, exclusions, and ingredient costs as
// of the transaction) — over non-void, non-deleted orders (ADR 0017). This
// function must apply that same filter: it is opened by clicking that cell, so
// any extra row here is a number the user did not ask for. Recomputing from
// the current BOM (the previous implementation) ignores all of that, so the
// parts never summed to the column.
//
// Three layers keep the parts honest:
//
// 1. Cost is frozen per row (ADR 0031): `order_item_ingredients
//    .cost_at_transaction` holds what the line actually paid, so new sales
//    need no re-pricing at all.
// 2. Legacy rows (written before that column) are re-priced at today's
//    average cost and rescaled to their own `cogsAtTransaction × quantity`.
//    Scaling per item — never per day — is what keeps two lines of the same
//    recipe, with different modifiers or bought at different prices, from
//    sharing one factor.
// 3. Whatever an **order** still exceeds its item targets (per-unit rounding,
//    an edited `totalCogs`) is absorbed into that order's own shares. Only
//    orders with no line items (createSalesRecord) and lines with no usable
//    cost become `unallocated`, instead of being smeared over real
//    ingredients.

/**
 * `daily_overrides.field` that stores a signed, channel-less omzet correction
 * (ADR 0028). Legacy day-level `omzet` overrides are migrated to this field.
 */
export const OMZET_ADJUSTMENT_FIELD = "omzet_adjustment";

// Per-day, per-channel P&L for the ledger (ADR 0028). Omzet per channel/day is
// the payout typed into Input Revenue when present, else Σ netSales for that
// channel; HPP stays Σ totalCogs. Legacy day-level overrides are read back as a
// channel-less `omzet_adjustment`. Void and soft-deleted orders are excluded
// (ADR 0017 #3); the per-channel arithmetic lives in `#/lib/finance-pnl`.
export const getDailyPnl = createServerFn({ method: "GET" })
  .validator(
    (data: { branchId?: string; dateFrom?: string; dateTo?: string; channel?: string }) => ({
      ...data,
      channel: z.enum(ORDER_CHANNEL_VALUES).optional().catch(undefined).parse(data.channel),
    }),
  )
  .handler(async ({ data }): Promise<DailyPnl[]> => {
    const user = await requireRole("super_admin", "admin_pusat", "auditor");
    return getDailyPnlCore(user, data);
  });

/** `getDailyPnl` minus the session lookup — the ADR 0015 core seam. */
export async function getDailyPnlCore(
  user: AppUser,
  data: { branchId?: string; dateFrom?: string; dateTo?: string; channel?: OrderChannel },
): Promise<DailyPnl[]> {
  if (user.role !== "super_admin" && user.role !== "admin_pusat" && user.role !== "auditor") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | admin_pusat | auditor)`,
    );
  }
  if (data.dateFrom && data.dateTo) validateDateRange(data.dateFrom, data.dateTo, 366);

  // One resolved scope for all three sources, so a branch filter cannot apply
  // to orders but silently not to payouts (or to the legacy adjustment).
  const orderBranch = await scopedBranchCondition(user, orders.branchId, data.branchId);
  const payoutBranch = await scopedBranchCondition(user, channelRevenues.branchId, data.branchId);
  const adjustmentBranch = await scopedBranchCondition(
    user,
    dailyOverrides.branchId,
    data.branchId,
  );

  const posDay = sql<string>`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta')`;

  const orderRows = await db
    .select({
      date: posDay,
      channel: orders.channel,
      orderCount: sql<number>`COUNT(*)`,
      grossSales: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
      netSales: sql<number>`COALESCE(SUM(${orders.netSales}), 0)`,
      hpp: sql<number>`COALESCE(SUM(${orders.totalCogs}), 0)`,
    })
    .from(orders)
    .where(
      and(
        ne(orders.status, "Void"),
        isNull(orders.deletedAt),
        orderBranch,
        data.channel ? eq(orders.channel, data.channel) : undefined,
        data.dateFrom ? sql`${posDay} >= ${data.dateFrom}` : undefined,
        data.dateTo ? sql`${posDay} <= ${data.dateTo}` : undefined,
      ),
    )
    .groupBy(posDay, orders.channel)
    .orderBy(posDay, orders.channel);

  const payoutRows = await db
    .select({
      date: channelRevenues.date,
      channel: channelRevenues.channel,
      amount: sql<number>`COALESCE(SUM(${channelRevenues.amount}), 0)`,
    })
    .from(channelRevenues)
    .where(
      and(
        payoutBranch,
        data.channel ? eq(channelRevenues.channel, data.channel) : undefined,
        data.dateFrom ? gte(channelRevenues.date, data.dateFrom) : undefined,
        data.dateTo ? lte(channelRevenues.date, data.dateTo) : undefined,
      ),
    )
    .groupBy(channelRevenues.date, channelRevenues.channel);

  // A channel filter cannot own a channel-less day adjustment: including it
  // would attribute money that belongs to no channel to the filtered one.
  const adjustmentRows = data.channel
    ? []
    : await db
        .select({ date: dailyOverrides.date, amount: dailyOverrides.value })
        .from(dailyOverrides)
        .where(
          and(
            eq(dailyOverrides.field, OMZET_ADJUSTMENT_FIELD),
            adjustmentBranch,
            data.dateFrom ? gte(dailyOverrides.date, data.dateFrom) : undefined,
            data.dateTo ? lte(dailyOverrides.date, data.dateTo) : undefined,
          ),
        );

  const orderAggregates: OrderAggregate[] = orderRows.map((r) => ({
    date: r.date,
    channel: r.channel,
    orderCount: Number(r.orderCount),
    grossSales: Number(r.grossSales),
    netSales: Number(r.netSales),
    hpp: Number(r.hpp),
  }));

  return buildDailyPnl(
    orderAggregates,
    payoutRows.map((r) => ({
      date: r.date,
      channel: r.channel,
      amount: Number(r.amount),
    })),
    adjustmentRows.map((r) => ({ date: r.date, amount: Number(r.amount) })),
  );
}

export interface ShiftCashVarianceRow {
  /** Shift close date (Asia/Jakarta). */
  tanggal: string;
  branchId: string;
  branchName: string | null;
  shiftId: string;
  /** Opening cash float (initial "Uang Kas"). */
  cashFloat: number;
  /** Sum of non-void Cash-method order totals recorded during the shift. */
  cashSales: number;
  /** Net mid-shift float adjustments (adds positive, drops negative). */
  cashAdjustments: number;
  /** cashFloat + cashSales + cashAdjustments — matches shifts.expectedCash. */
  expectedCash: number;
  actualCash: number;
  variance: number;
  /** NULL until the shift is closed with expectedCash computed. */
  closedAt: Date | null;
}

// Per-shift cash reconciliation: variance between the physical cash the
// kasir counted at close and the expected drawer total (float + cash sales).
// Only closed shifts with an expectedCash value appear — shifts closed before
// the reconciliation feature shipped have expectedCash NULL and are excluded.
export const getShiftCashVariance = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string; dateFrom?: string; dateTo?: string }) => data)
  .handler(async ({ data }): Promise<ShiftCashVarianceRow[]> => {
    // Mirrors the finance page's RoleGuard (super_admin + admin_pusat + auditor)
    // — a narrower guard here surfaces as a mysterious empty state in the UI.
    const user = await requireRole("super_admin", "admin_pusat", "auditor");
    const branchCondition = await scopedBranchCondition(user, shifts.branchId, data.branchId);

    const conditions = [
      eq(shifts.status, "Closed"),
      isNotNull(shifts.expectedCash),
      isNotNull(shifts.actualCash),
      isNotNull(shifts.endTime),
    ];
    if (branchCondition) conditions.push(branchCondition);
    if (data.dateFrom)
      conditions.push(
        sql`DATE((${shifts.endTime} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${data.dateFrom}`,
      );
    if (data.dateTo)
      conditions.push(
        sql`DATE((${shifts.endTime} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${data.dateTo}`,
      );

    const rows = await db
      .select({
        tanggal: sql<string>`DATE((${shifts.endTime} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta')`,
        branchId: shifts.branchId,
        branchName: branches.name,
        shiftId: shifts.id,
        cashFloat: shifts.cashFloat,
        expectedCash: shifts.expectedCash,
        actualCash: shifts.actualCash,
        closedAt: shifts.endTime,
      })
      .from(shifts)
      .innerJoin(branches, eq(branches.id, shifts.branchId))
      .where(and(...conditions))
      .orderBy(desc(shifts.endTime));

    // Per-shift cash order totals — one aggregate query for the whole set,
    // mapped back by shiftId (avoids a correlated subquery per row).
    const shiftIds = rows.map((r) => r.shiftId);
    const salesRows =
      shiftIds.length > 0
        ? await db
            .select({
              shiftId: orders.shiftId,
              total: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
            })
            .from(orders)
            .where(
              and(
                inArray(orders.shiftId, shiftIds),
                eq(orders.paymentMethod, "Cash"),
                ne(orders.status, "Void"),
              ),
            )
            .groupBy(orders.shiftId)
        : [];
    const salesByShift = new Map(salesRows.map((s) => [s.shiftId, Number(s.total)]));

    // Net mid-shift adjustments per shift from the shiftEdits audit rows
    // (new − old, summed: adds positive, drops negative).
    const editRows =
      shiftIds.length > 0
        ? await db
            .select({
              shiftId: shiftEdits.shiftId,
              oldValue: shiftEdits.oldValue,
              newValue: shiftEdits.newValue,
            })
            .from(shiftEdits)
            .where(
              and(inArray(shiftEdits.shiftId, shiftIds), eq(shiftEdits.fieldName, "cashFloat")),
            )
        : [];
    const adjustmentsByShift = new Map<string, number>();
    for (const e of editRows) {
      const delta = Number(e.newValue) - Number(e.oldValue ?? "0");
      adjustmentsByShift.set(e.shiftId, (adjustmentsByShift.get(e.shiftId) ?? 0) + delta);
    }

    return rows.map((r) => {
      const cashSales = salesByShift.get(r.shiftId) ?? 0;
      const cashAdjustments = adjustmentsByShift.get(r.shiftId) ?? 0;
      return {
        tanggal: r.tanggal,
        branchId: r.branchId,
        branchName: r.branchName,
        shiftId: r.shiftId,
        cashFloat: r.cashFloat,
        cashSales,
        cashAdjustments,
        expectedCash: r.expectedCash!,
        actualCash: r.actualCash!,
        variance: r.actualCash! - r.expectedCash!,
        closedAt: r.closedAt,
      };
    });
  });

export interface ShiftCashTransactionRow {
  /** "order" = cash sale (in), "float_adjust" = mid-shift add/drop (±). */
  type: "order" | "float_adjust";
  amount: number;
  /** Direction relative to the drawer: in (sale/setor masuk) or out. */
  direction: "in" | "out";
  /** Order code or adjustment reason. */
  label: string | null;
  occurredAt: Date;
}

// Detailed cash movements within one shift: each non-void Cash order and each
// mid-shift float adjustment (from the shiftEdits audit rows). Used by the
// finance reconciliation detail view.
export const getShiftCashTransactions = createServerFn({ method: "GET" })
  .validator((data: { shiftId: string }) => data)
  .handler(async ({ data }): Promise<ShiftCashTransactionRow[]> => {
    // Same guard as getShiftCashVariance — the detail feeds its table.
    const user = await requireRole("super_admin", "admin_pusat", "auditor");

    // The shift id arrives from the client, so the shift's own branch is what
    // decides access — not a branch filter the caller could omit.
    const [shift] = await db
      .select({ branchId: shifts.branchId })
      .from(shifts)
      .where(eq(shifts.id, data.shiftId))
      .limit(1);
    if (!shift) throw new Error("Shift tidak ditemukan");
    const branchIds = await scopedBranchIds(user);
    if (branchIds && !branchIds.includes(shift.branchId)) {
      throw new Error("Forbidden: shift ini di luar cabang yang Anda awasi");
    }

    const orderRows = await db
      .select({
        orderCode: orders.orderCode,
        totalAmount: orders.totalAmount,
        createdAt: orders.createdAt,
      })
      .from(orders)
      .where(
        and(
          eq(orders.shiftId, data.shiftId),
          eq(orders.paymentMethod, "Cash"),
          ne(orders.status, "Void"),
        ),
      )
      .orderBy(orders.createdAt);

    const editRows = await db
      .select({
        oldValue: shiftEdits.oldValue,
        newValue: shiftEdits.newValue,
        createdAt: shiftEdits.createdAt,
      })
      .from(shiftEdits)
      .where(and(eq(shiftEdits.shiftId, data.shiftId), eq(shiftEdits.fieldName, "cashFloat")))
      .orderBy(shiftEdits.createdAt);

    const txs: ShiftCashTransactionRow[] = [
      ...orderRows.map((o) => ({
        type: "order" as const,
        amount: o.totalAmount,
        direction: "in" as const,
        label: o.orderCode ?? null,
        occurredAt: o.createdAt,
      })),
      ...editRows.map((e) => {
        const delta = Number(e.newValue) - Number(e.oldValue ?? "0");
        return {
          type: "float_adjust" as const,
          amount: Math.abs(delta),
          direction: delta >= 0 ? ("in" as const) : ("out" as const),
          label: delta >= 0 ? "Tambah kas" : "Ambil dari laci",
          occurredAt: e.createdAt,
        };
      }),
    ];

    return txs.sort((a, b) => new Date(a.occurredAt).getTime() - new Date(b.occurredAt).getTime());
  });

// ─── Manual ledger entries (finance page "Manual" column) ───

export interface ManualFinanceEntry {
  id: string;
  date: string;
  kind: "revenue" | "expense";
  /** Channel for channel revenues; null for manual (no-channel) revenues. */
  channel: string | null;
  /** Expense category (expenses only). */
  category: string | null;
  amount: number;
  notes: string | null;
}

// Flat feed of manually-input finance entries for the finance page's Manual
// column: manual + channel revenues (via "Input Revenue") and operational
// expenses (via "Input Pengeluaran"). All entries are memo-only notes (ADR
// 0017) — they never enter omzet or the P&L. Waste-derived expenses are
// excluded — they are system-generated, not input through the buttons.
export const getManualFinanceEntries = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string; dateFrom: string; dateTo: string }) => data)
  .handler(async ({ data }): Promise<ManualFinanceEntry[]> => {
    const user = await requireRole("super_admin", "admin_pusat", "auditor");
    validateDateRange(data.dateFrom, data.dateTo, 366);

    const revenueBranch = await scopedBranchCondition(user, manualRevenues.branchId, data.branchId);
    const channelBranch = await scopedBranchCondition(
      user,
      channelRevenues.branchId,
      data.branchId,
    );
    const expenseBranch = await scopedBranchCondition(
      user,
      operationalExpenses.branchId,
      data.branchId,
    );

    const revenueConditions = [
      gte(manualRevenues.date, data.dateFrom),
      lte(manualRevenues.date, data.dateTo),
      revenueBranch,
    ];
    const manualRevenueRows = await db
      .select({
        id: manualRevenues.id,
        date: manualRevenues.date,
        amount: manualRevenues.amount,
        notes: manualRevenues.notes,
      })
      .from(manualRevenues)
      .where(and(...revenueConditions));

    const channelConditions = [
      gte(channelRevenues.date, data.dateFrom),
      lte(channelRevenues.date, data.dateTo),
      channelBranch,
    ];
    const channelRevenueRows = await db
      .select({
        id: channelRevenues.id,
        date: channelRevenues.date,
        amount: channelRevenues.amount,
        notes: channelRevenues.notes,
        channel: channelRevenues.channel,
      })
      .from(channelRevenues)
      .where(and(...channelConditions));

    const expenseConditions = [
      isNull(operationalExpenses.wasteEntryId),
      gte(operationalExpenses.date, data.dateFrom),
      lte(operationalExpenses.date, data.dateTo),
      expenseBranch,
    ];
    const expenseRows = await db
      .select({
        id: operationalExpenses.id,
        date: operationalExpenses.date,
        amount: operationalExpenses.amount,
        notes: operationalExpenses.notes,
        category: operationalExpenses.category,
      })
      .from(operationalExpenses)
      .where(and(...expenseConditions));

    return [
      ...manualRevenueRows.map((r) => ({
        ...r,
        kind: "revenue" as const,
        channel: null,
        category: null,
      })),
      ...channelRevenueRows.map((r) => ({
        ...r,
        kind: "revenue" as const,
        channel: r.channel,
        category: null,
      })),
      ...expenseRows.map((r) => ({
        ...r,
        kind: "expense" as const,
        channel: null,
        category: r.category,
      })),
    ].sort((a, b) => a.date.localeCompare(b.date));
  });

export const getDailyHppBreakdown = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string; date: string; channel?: string }) => ({
    ...data,
    channel: z.enum(ORDER_CHANNEL_VALUES).optional().catch(undefined).parse(data.channel),
  }))
  .handler(async ({ data }): Promise<HppBreakdown> => {
    const user = await requireRole("super_admin", "admin_pusat", "auditor");
    return getDailyHppBreakdownCore(user, data);
  });

/** `getDailyHppBreakdown` minus the session lookup — the ADR 0015 core seam. */
export async function getDailyHppBreakdownCore(
  user: AppUser,
  data: { branchId?: string; date: string; channel?: OrderChannel },
): Promise<HppBreakdown> {
  if (user.role !== "super_admin" && user.role !== "admin_pusat" && user.role !== "auditor") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | admin_pusat | auditor)`,
    );
  }

  // ADR 0017: void orders are excluded from every aggregate and reported
  // separately. This drill-down opens from the ledger's HPP cell, so it must
  // use the ledger's own filter — a voided sale still carries its original
  // `totalCogs` (voiding restores inventory, it does not zero the cost), so
  // counting it charged HPP for food that was never sold and made the modal
  // total disagree with the cell it was opened from. Soft-deleted orders are
  // excluded for the same reason.
  const orderConditions = [ne(orders.status, "Void"), isNull(orders.deletedAt)];
  const branchCondition = await scopedBranchCondition(user, orders.branchId, data.branchId);
  if (branchCondition) orderConditions.push(branchCondition);
  if (data.channel) orderConditions.push(eq(orders.channel, data.channel));
  orderConditions.push(
    sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') = ${data.date}`,
  );

  // Every (non-void) order for the day. Per-order rows, not one SUM, because
  // the breakdown reconciles order by order.
  const orderRows = await db
    .select({ id: orders.id, totalCogs: orders.totalCogs })
    .from(orders)
    .where(orderConditions.length > 0 ? and(...orderConditions) : undefined);
  const dayTotalCogs = orderRows.reduce((s, r) => s + Number(r.totalCogs), 0);

  // Line items of those orders, grouped by order. Orders absent here are the
  // manual "Data Penjualan" entries (no items): their HPP has no composition
  // and stays unallocated rather than being smeared over other ingredients.
  const itemRows = await db
    .select({
      orderId: orders.id,
      orderItemId: orderItems.id,
      recipeId: orderItems.recipeId,
      recipeName: recipes.name,
      quantity: orderItems.quantity,
      cogsAtTransaction: orderItems.cogsAtTransaction,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .innerJoin(recipes, eq(orderItems.recipeId, recipes.id))
    .where(orderConditions.length > 0 ? and(...orderConditions) : undefined);

  if (orderRows.length === 0 || dayTotalCogs === 0) {
    return { rows: [], totalCogs: dayTotalCogs, unallocated: dayTotalCogs, menus: [] };
  }

  // One batched resolver call for the whole day (ADR 0031 also gives each
  // row its sale-time cost, so new sales need no rescaling at all).
  const resolved = await resolvePersistedItemsIngredients(
    itemRows.map((r) => r.orderItemId),
    { includeCost: true },
  );

  const itemsByOrder = new Map<string, HppItemInput[]>();
  for (const row of itemRows) {
    const item = resolved.get(row.orderItemId);
    if (!item) continue;
    const list = itemsByOrder.get(row.orderId) ?? [];
    list.push({
      ingredients: item.ingredients,
      cogsAtTransaction: row.cogsAtTransaction,
      quantity: row.quantity,
      costSource: item.costSource,
    });
    itemsByOrder.set(row.orderId, list);
  }

  const allocation = allocateHpp(
    orderRows.map((order) => ({
      totalCogs: Number(order.totalCogs),
      items: itemsByOrder.get(order.id) ?? [],
    })),
    dayTotalCogs,
  );

  // Recipe-kind add-ons are sold as a modifier, never as an order item of their
  // own. Split their frozen cost out of the parent menu so "HPP per Menu" can
  // show the add-on as its own line. Ingredient-kind modifiers have no menu
  // identity and stay inside the parent; exclusions stay there too (they are
  // adjustments to the parent, not a sold portion). `priceAtTransaction IS
  // NULL` marks pre-ADR-0039 rows whose modifier cost was never captured — they
  // stay in the parent rather than inventing a split.
  const itemIds = itemRows.map((row) => row.orderItemId);
  const modifierRows =
    itemIds.length > 0
      ? await db
          .select({
            orderItemId: orderItemModifiers.orderItemId,
            cogsAtTransaction: orderItemModifiers.cogsAtTransaction,
            priceAtTransaction: orderItemModifiers.priceAtTransaction,
            isExclusion: modifiers.isExclusion,
            addonRecipeId: modifierRecipes.recipeId,
            addonQuantity: modifierRecipes.quantity,
          })
          .from(orderItemModifiers)
          .innerJoin(modifiers, eq(orderItemModifiers.modifierId, modifiers.id))
          .leftJoin(modifierRecipes, eq(orderItemModifiers.modifierId, modifierRecipes.modifierId))
          .where(inArray(orderItemModifiers.orderItemId, itemIds))
      : [];

  const addonRecipeIds: string[] = [];
  const modifierRowsByItem = new Map<
    string,
    Array<{ cogsAtTransaction: number; addonRecipeId: string; addonQuantity: number }>
  >();
  for (const row of modifierRows) {
    // Split only rows with a frozen cost. Pre-ADR-0039 rows have cogs 0 and no
    // price; they stay inside the parent instead of rendering a zero-cost
    // add-on that was actually charged.
    const hasFrozenCost = row.priceAtTransaction !== null || row.cogsAtTransaction !== 0;
    if (!hasFrozenCost || row.isExclusion || !row.addonRecipeId) continue;
    const addonQuantity = Number(row.addonQuantity ?? 0);
    if (!(addonQuantity > 0)) continue;
    addonRecipeIds.push(row.addonRecipeId);
    const list = modifierRowsByItem.get(row.orderItemId) ?? [];
    list.push({
      cogsAtTransaction: Number(row.cogsAtTransaction),
      addonRecipeId: row.addonRecipeId,
      addonQuantity,
    });
    modifierRowsByItem.set(row.orderItemId, list);
  }

  const uniqueAddonRecipeIds = [...new Set(addonRecipeIds)];
  const addonRecipeMeta =
    uniqueAddonRecipeIds.length > 0
      ? await db
          .select({ id: recipes.id, name: recipes.name, alias: recipes.alias })
          .from(recipes)
          .where(inArray(recipes.id, uniqueAddonRecipeIds))
      : [];
  const addonUnitCosts = await resolveRecipeUnitCosts(uniqueAddonRecipeIds);
  const addonMetaById = new Map(addonRecipeMeta.map((recipe) => [recipe.id, recipe]));

  // Per-menu reconciliation from the same resolved lines. `currentCost` is the
  // identical composition at today's average cost, so a frozen line and a live
  // one compare apples to apples (modifiers and exclusions included).
  const menuLines: MenuCogsLine[] = [];
  for (const row of itemRows) {
    const resolvedItem = resolved.get(row.orderItemId);
    const currentLineCogs =
      resolvedItem?.ingredients.reduce((sum, ing) => sum + (ing.currentCost ?? 0), 0) ?? 0;
    let parentFrozen = Number(row.cogsAtTransaction);
    let parentCurrent = currentLineCogs / (row.quantity || 1);

    for (const modifier of modifierRowsByItem.get(row.orderItemId) ?? []) {
      const addonCurrent = addonUnitCosts.get(modifier.addonRecipeId) ?? 0;
      parentFrozen -= modifier.cogsAtTransaction;
      parentCurrent -= addonCurrent * modifier.addonQuantity;

      const meta = addonMetaById.get(modifier.addonRecipeId);
      menuLines.push({
        recipeId: modifier.addonRecipeId,
        name: meta?.alias ?? meta?.name ?? modifier.addonRecipeId,
        quantity: row.quantity * modifier.addonQuantity,
        cogsAtTransaction: modifier.cogsAtTransaction / modifier.addonQuantity,
        currentCogs: addonCurrent,
      });
    }

    menuLines.push({
      recipeId: row.recipeId,
      name: row.recipeName,
      quantity: row.quantity,
      // Per-unit rounding can make the split drift by a rupiah; the menu table
      // is diagnostic, so clamp instead of rendering a negative menu cost.
      cogsAtTransaction: Math.max(0, parentFrozen),
      currentCogs: Math.max(0, parentCurrent),
    });
  }

  const result: HppBreakdownRow[] = allocation.rows.map((row) => ({
    ...row,
    category: "", // filled in below, batched
  }));

  // Batch category lookup for the distinct ingredients.
  const ids = result.map((r) => r.ingredientId);
  const categoryMap = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = await db
      .select({ id: ingredients.id, category: ingredients.category })
      .from(ingredients)
      .where(inArray(ingredients.id, chunk));
    for (const r of rows) categoryMap.set(r.id, r.category);
  }
  for (const r of result) r.category = categoryMap.get(r.ingredientId) ?? "";

  return {
    rows: result,
    totalCogs: dayTotalCogs,
    unallocated: allocation.unallocated,
    menus: compareMenuCogs(menuLines),
  };
}

export interface OmzetChannelRow {
  channel: string;
  orderCount: number;
  /** Σ totalAmount — gross before discounts. */
  grossSales: number;
  /** Σ netSales — POS net, the audit column and the fallback omzet. */
  posNet: number;
  /** Payout input for this day+channel, null when none was typed. */
  payout: number | null;
  /** payout ?? posNet — the omzet the ledger reports. */
  omzet: number;
  source: "payout" | "pos";
}

export interface OmzetBreakdown {
  /** Gross order sales (Σ totalAmount), non-void — before discount/MDR. */
  grossSales: number;
  /** Σ merchantDiscount, non-void. */
  merchantDiscount: number;
  /** Σ mdrFee, non-void. */
  mdrFee: number;
  /** Σ netSales, non-void — the modelled POS net. */
  orderNetSales: number;
  /** Manual revenue for the day — memo only, never in omzet (ADR 0017). */
  manualRevenue: number;
  /** Σ channel payouts for the day. */
  payout: number;
  /** Channel-less legacy omzet adjustment (0 when a channel filter is active). */
  adjustment: number;
  /** Σ per-channel omzet + adjustment — the day row's Omzet. */
  effectiveOmzet: number;
  orderCount: number;
  /** Void orders excluded from omzet (ADR 0017 #3) — shown for auditability. */
  voidCount: number;
  voidAmount: number;
  perChannel: OmzetChannelRow[];
}

// Per-day Omzet detail so the user can verify the ledger: the gross → net
// derivation (discount, MDR), the memo-only manual revenue, and the payout/POS
// basis behind every channel row (ADR 0028). The per-channel arithmetic is the
// same `buildDailyPnl` the ledger uses, so the expansion can never disagree
// with the row it expands. Void orders are excluded (ADR 0017) but reported so
// the gap vs the POS journal stays explainable.
export const getOmzetBreakdown = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string; date: string; channel?: string }) => ({
    ...data,
    channel: z.enum(ORDER_CHANNEL_VALUES).optional().catch(undefined).parse(data.channel),
  }))
  .handler(async ({ data }): Promise<OmzetBreakdown> => {
    const user = await requireRole("super_admin", "admin_pusat", "auditor");
    const branchCondition = await scopedBranchCondition(user, orders.branchId, data.branchId);
    const manualBranchCondition = await scopedBranchCondition(
      user,
      manualRevenues.branchId,
      data.branchId,
    );

    const conditions = [];
    if (branchCondition) conditions.push(branchCondition);
    if (data.channel) conditions.push(eq(orders.channel, data.channel));
    conditions.push(
      sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') = ${data.date}`,
    );
    const nonVoid = [...conditions, ne(orders.status, "Void"), isNull(orders.deletedAt)];
    const voidOnly = [...conditions, eq(orders.status, "Void"), isNull(orders.deletedAt)];

    const [totalsRow] = await db
      .select({
        grossSales: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
        merchantDiscount: sql<number>`COALESCE(SUM(${orders.merchantDiscount}), 0)`,
        mdrFee: sql<number>`COALESCE(SUM(${orders.mdrFee}), 0)`,
        netSales: sql<number>`COALESCE(SUM(${orders.netSales}), 0)`,
        orderCount: sql<number>`COUNT(*)`,
      })
      .from(orders)
      .where(and(...nonVoid));

    const [voidRow] = await db
      .select({
        count: sql<number>`COUNT(*)`,
        amount: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
      })
      .from(orders)
      .where(and(...voidOnly));

    const perChannelOrders = await db
      .select({
        channel: orders.channel,
        orderCount: sql<number>`COUNT(*)`,
        grossSales: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
        netSales: sql<number>`COALESCE(SUM(${orders.netSales}), 0)`,
        hpp: sql<number>`COALESCE(SUM(${orders.totalCogs}), 0)`,
      })
      .from(orders)
      .where(and(...nonVoid))
      .groupBy(orders.channel);

    // Manual revenue is memo-only (ADR 0017): shown for reference in the
    // breakdown, never added into omzet. No-channel manual revenue is omitted
    // when a specific channel is selected, mirroring the ledger.
    const manualRevConditions = [eq(manualRevenues.date, data.date), manualBranchCondition];
    const [manualRevRow] = data.channel
      ? [undefined]
      : await db
          .select({
            total: sql<number>`COALESCE(SUM(${manualRevenues.amount}), 0)`,
          })
          .from(manualRevenues)
          .where(and(...manualRevConditions));

    const channelBranchCondition = await scopedBranchCondition(
      user,
      channelRevenues.branchId,
      data.branchId,
    );
    const channelRevConditions = [
      eq(channelRevenues.date, data.date),
      channelBranchCondition,
      data.channel ? eq(channelRevenues.channel, data.channel) : undefined,
    ];
    const channelRevRows = await db
      .select({
        channel: channelRevenues.channel,
        total: sql<number>`COALESCE(SUM(${channelRevenues.amount}), 0)`,
      })
      .from(channelRevenues)
      .where(and(...channelRevConditions))
      .groupBy(channelRevenues.channel);

    const adjustmentBranchCondition = await scopedBranchCondition(
      user,
      dailyOverrides.branchId,
      data.branchId,
    );
    const [adjustmentRow] = data.channel
      ? [undefined]
      : await db
          .select({ value: sql<number>`COALESCE(SUM(${dailyOverrides.value}), 0)` })
          .from(dailyOverrides)
          .where(
            and(
              eq(dailyOverrides.date, data.date),
              eq(dailyOverrides.field, OMZET_ADJUSTMENT_FIELD),
              adjustmentBranchCondition,
            ),
          );

    // Same aggregation as the ledger row (ADR 0028) over a single day.
    const [day] = buildDailyPnl(
      perChannelOrders.map((r) => ({
        date: data.date,
        channel: r.channel,
        orderCount: Number(r.orderCount),
        grossSales: Number(r.grossSales),
        netSales: Number(r.netSales),
        hpp: Number(r.hpp),
      })),
      channelRevRows.map((r) => ({
        date: data.date,
        channel: r.channel,
        amount: Number(r.total),
      })),
      adjustmentRow ? [{ date: data.date, amount: Number(adjustmentRow.value) }] : [],
    );

    const channelRevTotal = channelRevRows.reduce((s, r) => s + Number(r.total), 0);
    return {
      grossSales: Number(totalsRow?.grossSales ?? 0),
      merchantDiscount: Number(totalsRow?.merchantDiscount ?? 0),
      mdrFee: Number(totalsRow?.mdrFee ?? 0),
      orderNetSales: Number(totalsRow?.netSales ?? 0),
      manualRevenue: Number(manualRevRow?.total ?? 0) + channelRevTotal,
      payout: day?.payout ?? 0,
      adjustment: day?.adjustment ?? 0,
      effectiveOmzet: day?.omzet ?? 0,
      orderCount: Number(totalsRow?.orderCount ?? 0),
      voidCount: Number(voidRow?.count ?? 0),
      voidAmount: Number(voidRow?.amount ?? 0),
      perChannel: (day?.channels ?? []).map((c) => ({
        channel: c.channel,
        orderCount: c.orderCount,
        grossSales: c.grossSales,
        posNet: c.netSales,
        payout: c.payout,
        omzet: c.omzet,
        source: c.source,
      })),
    };
  });

// User-parameterized core (ADR-0015). Mirrors the wrapper's requireRole guard.
export async function upsertDailyOverrideCore(
  user: AppUser,
  data: { branchId: string; date: string; field: string; value: number },
) {
  await requireOpenPeriod(user);

  if (user.role !== "super_admin" && user.role !== "admin_pusat") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | admin_pusat)`,
    );
  }

  const existing = await db
    .select()
    .from(dailyOverrides)
    .where(
      and(
        eq(dailyOverrides.branchId, data.branchId),
        eq(dailyOverrides.date, data.date),
        eq(dailyOverrides.field, data.field),
      ),
    )
    .limit(1);

  // Zero means "no adjustment" (ADR 0028): clearing the cell deletes the row
  // instead of leaving a value that would keep the ledger flagged as adjusted.
  if (data.value === 0) {
    if (existing.length > 0) {
      await db.delete(dailyOverrides).where(eq(dailyOverrides.id, existing[0].id));
    }
    return { success: true };
  }

  if (existing.length > 0) {
    await db
      .update(dailyOverrides)
      .set({ value: data.value, updatedAt: new Date() })
      .where(eq(dailyOverrides.id, existing[0].id));
  } else {
    await db.insert(dailyOverrides).values({
      branchId: data.branchId,
      date: data.date,
      field: data.field,
      value: data.value,
    });
  }

  return { success: true };
}

export const upsertDailyOverride = createServerFn({ method: "POST" })
  .validator((data: { branchId: string; date: string; field: string; value: number }) => data)
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "admin_pusat");
    return upsertDailyOverrideCore(user, data);
  });

// ─── Breakdown per Channel (Channel P&L, ADR 0017 net basis) ───

export interface ChannelPnlRow {
  tanggal: string;
  channel: string;
  orderCount: number;
  /** Σ orders.totalAmount — harga jual sebelum potongan (Omzet POS). */
  grossSales: number;
  /** Σ orders.totalCogs — HPP channel. */
  hpp: number;
  /** Σ orders.merchantDiscount + mdrFee — potongan channel/platform. */
  discountAndMdr: number;
  /** Σ orders.netSales — net POS (referensi/audit, bukan Omzet Real). */
  netSales: number;
  /**
   * Omzet Real: nilai yang diinput via Input Revenue (Per Channel) untuk
   * tanggal+channel ini, atau null bila belum ada input. Unique constraint
   * (branch, date, channel) menjamin maksimal satu baris input per sel.
   */
  omzetReal: number | null;
  /**
   * Margin = (omzetReal − hpp) / omzetReal. null bila tidak ada input
   * (atau input ≤ 0) — tanpa Omzet Real tidak ada margin yang bisa dihitung.
   */
  margin: number | null;
}

// Per-day, per-channel P&L from orders, overlaid with Input Revenue.
// Omzet POS, HPP, and net POS selalu dari orders; Omzet Real HANYA dari
// channel_revenues (input manual per channel) — null bila belum diinput.
// Margin dihitung dari Omzet Real. Void dan soft-deleted orders dikecualikan
// (ADR 0017 #3). Manual revenue tetap memo (ADR 0017 #2) dan tidak masuk
// agregat P&L lain — pengecualiannya justru kolom ini (ADR 0024).
export const getChannelPnl = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string; dateFrom?: string; dateTo?: string }) => data)
  .handler(async ({ data }): Promise<ChannelPnlRow[]> => {
    const user = await requireRole("super_admin", "admin_pusat", "auditor");
    return getChannelPnlCore(user, data);
  });

/** `getChannelPnl` minus the session lookup — the ADR 0015 core seam. */
export async function getChannelPnlCore(
  user: AppUser,
  data: { branchId?: string; dateFrom?: string; dateTo?: string },
): Promise<ChannelPnlRow[]> {
  if (user.role !== "super_admin" && user.role !== "admin_pusat" && user.role !== "auditor") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | admin_pusat | auditor)`,
    );
  }

  const orderBranch = await scopedBranchCondition(user, orders.branchId, data.branchId);
  const payoutBranch = await scopedBranchCondition(user, channelRevenues.branchId, data.branchId);

  const posDay = sql<string>`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta')`;
  const conditions = [
    ne(orders.status, "Void"),
    isNull(orders.deletedAt),
    orderBranch,
    data.dateFrom ? sql`${posDay} >= ${data.dateFrom}` : undefined,
    data.dateTo ? sql`${posDay} <= ${data.dateTo}` : undefined,
  ];

  // Input revenue per tanggal+channel (scope cabang sama dengan sisi POS).
  const revenueAgg = db
    .select({
      date: channelRevenues.date,
      channel: channelRevenues.channel,
      total: sql<number>`COALESCE(SUM(${channelRevenues.amount}), 0)`.as("total"),
      entries: sql<number>`COUNT(*)`.as("entries"),
    })
    .from(channelRevenues)
    .where(
      and(
        payoutBranch,
        data.dateFrom ? gte(channelRevenues.date, data.dateFrom) : undefined,
        data.dateTo ? lte(channelRevenues.date, data.dateTo) : undefined,
      ),
    )
    .groupBy(channelRevenues.date, channelRevenues.channel)
    .as("revenue_agg");

  const rows = await db
    .select({
      tanggal: posDay,
      channel: orders.channel,
      orderCount: sql<number>`COUNT(*)`,
      grossSales: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
      hpp: sql<number>`COALESCE(SUM(${orders.totalCogs}), 0)`,
      discountAndMdr: sql<number>`COALESCE(SUM(${orders.merchantDiscount} + ${orders.mdrFee}), 0)`,
      netSales: sql<number>`COALESCE(SUM(${orders.netSales}), 0)`,
      revenueTotal: sql<number | null>`SUM(${revenueAgg.total})`,
      revenueEntries: sql<number | null>`SUM(${revenueAgg.entries})`,
    })
    .from(orders)
    .leftJoin(
      revenueAgg,
      and(sql`${revenueAgg.date}::date = ${posDay}`, eq(revenueAgg.channel, orders.channel)),
    )
    .where(and(...conditions))
    .groupBy(posDay, orders.channel, revenueAgg.total, revenueAgg.entries)
    .orderBy(posDay, orders.channel);

  return rows.map((r) => {
    const hpp = Number(r.hpp);
    const entries = Number(r.revenueEntries ?? 0);
    const omzetReal = entries > 0 ? Number(r.revenueTotal) : null;
    return {
      tanggal: r.tanggal,
      channel: r.channel,
      orderCount: Number(r.orderCount),
      grossSales: Number(r.grossSales),
      hpp,
      discountAndMdr: Number(r.discountAndMdr),
      netSales: Number(r.netSales),
      omzetReal,
      margin: omzetReal !== null && omzetReal > 0 ? (omzetReal - hpp) / omzetReal : null,
    };
  });
}

// ─── Rincian Stok Keluar Harian (usage per bahan) ───

export interface DailyUsageRow {
  ingredientId: string;
  name: string;
  /** Satuan stok bahan (ml, gr, pack, pcs, ...). */
  unit: string;
  /** Total stok keluar (OUT) untuk bahan ini dalam periode. */
  quantity: number;
  /** Nilai persediaan keluar (quantity × averageCost saat ini) — estimasi. */
  estimatedValue: number;
  /**
   * The same OUT movements split by what caused them, so a total larger than
   * sales can be explained rather than argued about. Always sums to
   * `quantity`; ordered by {@link USAGE_SOURCE_ORDER}.
   */
  sources: { source: UsageSource; quantity: number }[];
}

// Rekap pemakaian bahan (stok keluar) dari stock_ledger. Mengagregasi SEMUA
// sumber OUT (POS, Data Penjualan, Waste, Waste BOM, produksi, penyesuaian
// manual) supaya angkanya cocok dengan Kartu Stok; kartu stok per gerakan
// tetap jadi tempat audit detail per referensi. Hanya bahan mentah
// (ingredientId terisi) — resep jadi (recipeId) dikeluarkan agar tidak
// dobel hitung dengan BOM bahan mentahnya.
//
// Cancelled documents are the exception. Voiding an order, cancelling a waste
// entry and cancelling a production each write compensating IN rows and flip the
// document's status, while the original OUT rows stay in the ledger for audit.
// This report only ever reads OUT rows, so without these filters a cancelled
// document would keep counting as consumption even though its stock went
// straight back (the Pucang bug). Filtering on status — instead of subtracting
// the reversal rows — keeps the correction in the period the consumption
// belonged to even when the cancellation happens later, and also drops older
// cancellations whose reversal rows are missing.
export const notVoidedOrderSql = sql`NOT EXISTS (
  SELECT 1 FROM orders
  WHERE orders.id::text = ${stockLedger.reference}
    AND orders.status = 'Void'
)`;

export const notCancelledWasteSql = sql`NOT EXISTS (
  SELECT 1 FROM waste_entries
  WHERE waste_entries.id::text = ${stockLedger.reference}
    AND waste_entries.status = 'Cancelled'
)`;

// Production writes both effects (inputs OUT, outputs IN) under a shared
// `YIELD-<id>` reference, so the id has to be read back out of the reference.
export const notCancelledProductionSql = sql`NOT EXISTS (
  SELECT 1 FROM yield_conversions
  WHERE ${stockLedger.reference} = 'YIELD-' || yield_conversions.id::text
    AND yield_conversions.status = 'Cancelled'
)`;

// Editing or deleting a supplier delivery writes a reversal OUT
// ("Revert Supplier Delivery …" / "Delete Supplier Delivery …"); an edit also
// re-applies the new quantity as an IN ("Supplier Delivery Update …"). Those
// rows cancel the delivery's own booking — they are procurement corrections,
// not physical usage. Counting them put a 312,500-pack "Revert" (a quantity
// field that had been filled with the price) at the top of Stok Keluar.
// Kartu Stok keeps the full trail; only this usage report ignores them.
export const notSupplierDeliveryCorrectionSql = sql`COALESCE(${stockLedger.notes}, '') NOT LIKE 'Revert Supplier Delivery%'
  AND COALESCE(${stockLedger.notes}, '') NOT LIKE 'Supplier Delivery Update%'
  AND COALESCE(${stockLedger.notes}, '') NOT LIKE 'Delete Supplier Delivery%'`;
export const getDailyIngredientUsage = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string; dateFrom?: string; dateTo?: string }) => data)
  .handler(async ({ data }): Promise<DailyUsageRow[]> => {
    const user = await requireAuth();
    return getDailyIngredientUsageCore(user, data);
  });

/** `getDailyIngredientUsage` minus the session lookup — the ADR 0015 core seam.
 *  Role scoping: super_admin/admin_pusat read any branch (or all); area_manager
 *  and auditor are locked to assigned branches; branch_admin/central_kitchen to
 *  their own branch. A client-supplied branchId outside that scope is ignored
 *  rather than honored, so the scope filter below always applies. */
export async function getDailyIngredientUsageCore(
  user: AppUser,
  data: { branchId?: string; dateFrom?: string; dateTo?: string },
): Promise<DailyUsageRow[]> {
  const branchCondition = await scopedBranchCondition(user, stockLedger.branchId, data.branchId);

  const conditions = [
    eq(stockLedger.type, "OUT"),
    isNull(stockLedger.recipeId),
    notVoidedOrderSql,
    notCancelledWasteSql,
    notCancelledProductionSql,
    notSupplierDeliveryCorrectionSql,
    branchCondition,
    data.dateFrom
      ? sql`DATE((${stockLedger.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${data.dateFrom}`
      : undefined,
    data.dateTo
      ? sql`DATE((${stockLedger.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${data.dateTo}`
      : undefined,
  ];

  const rows = await db
    .select({
      ingredientId: stockLedger.ingredientId,
      name: ingredients.name,
      unit: ingredients.stockUnit,
      quantity: sql<number>`COALESCE(SUM(${stockLedger.quantity}), 0)`,
      avgCost: ingredients.averageCost,
    })
    .from(stockLedger)
    .leftJoin(ingredients, eq(stockLedger.ingredientId, ingredients.id))
    .where(and(...conditions))
    .groupBy(
      stockLedger.ingredientId,
      ingredients.name,
      ingredients.stockUnit,
      ingredients.averageCost,
    )
    .orderBy(sql`COALESCE(SUM(${stockLedger.quantity}), 0) DESC`);

  // Same movements, split by cause. Grouped separately rather than as a
  // window/aggregate on the rows above so the classification stays one plain
  // GROUP BY on the same predicate.
  const sourceRows = await db
    .select({
      ingredientId: stockLedger.ingredientId,
      source: usageSourceSql(stockLedger.notes, stockLedger.reference),
      quantity: sql<number>`COALESCE(SUM(${stockLedger.quantity}), 0)`,
    })
    .from(stockLedger)
    .leftJoin(ingredients, eq(stockLedger.ingredientId, ingredients.id))
    .where(and(...conditions))
    .groupBy(stockLedger.ingredientId, usageSourceSql(stockLedger.notes, stockLedger.reference));

  const byIngredient = new Map<string, Map<UsageSource, number>>();
  for (const r of sourceRows) {
    if (r.ingredientId === null) continue;
    let bucket = byIngredient.get(r.ingredientId);
    if (!bucket) {
      bucket = new Map();
      byIngredient.set(r.ingredientId, bucket);
    }
    bucket.set(r.source, Number(r.quantity));
  }

  // Estimasi nilai pakai averageCost saat ini — bukan snapshot harga saat
  // gerakan terjadi. Cukup untuk perbandingan antar bahan, bukan untuk
  // akuntansi (HPP resmi tetap dari orders.totalCogs).
  return rows.flatMap((r) => {
    if (r.ingredientId === null) return [];
    const bucket = byIngredient.get(r.ingredientId);
    const sources = USAGE_SOURCE_ORDER.flatMap((source) => {
      const qty = bucket?.get(source);
      return qty === undefined ? [] : [{ source, quantity: qty }];
    });
    return [
      {
        ingredientId: r.ingredientId,
        name: r.name ?? "-",
        unit: r.unit ?? "",
        quantity: Number(r.quantity),
        estimatedValue: Number(r.quantity) * Number(r.avgCost ?? 0),
        sources,
      },
    ];
  });
}

// User-parameterized core (ADR-0015). Mirrors the wrapper's requireRole guard.
export async function createManualRevenueCore(
  user: AppUser,
  data: {
    branchId: string;
    date: string;
    amount: number;
    brandBreakdown?: { brandId: string; amount: number }[];
    notes?: string;
  },
) {
  await requireOpenPeriod(user);

  if (user.role !== "super_admin" && user.role !== "admin_pusat") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | admin_pusat)`,
    );
  }

  const [revenue] = await db
    .insert(manualRevenues)
    .values({
      branchId: data.branchId,
      date: data.date,
      amount: data.amount,
      notes: data.notes,
      submittedBy: user.id,
    })
    .returning();

  if (data.brandBreakdown?.length) {
    await db.insert(manualRevenueBrandBreakdowns).values(
      data.brandBreakdown.map((b) => ({
        manualRevenueId: revenue.id,
        brandId: b.brandId,
        amount: b.amount,
      })),
    );
  }

  await logSystemAction(
    user,
    "Create Manual Revenue",
    `Manual revenue Rp${data.amount.toLocaleString()} (${data.branchId}) dicatat oleh ${user.name}`,
  );
  await logAudit(user, "revenues", revenue.id, "CREATE", undefined, revenue);

  return revenue;
}

export const createManualRevenue = createServerFn({ method: "POST" })
  .validator(
    (data: {
      branchId: string;
      date: string;
      amount: number;
      brandBreakdown?: { brandId: string; amount: number }[];
      notes?: string;
    }) => data,
  )
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "admin_pusat");
    return createManualRevenueCore(user, data);
  });

export const getChannelRevenues = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string; date?: string }) => data)
  .handler(async ({ data }) => {
    await requireRole("super_admin");

    const result = await db
      .select()
      .from(channelRevenues)
      .where(
        and(
          data.branchId ? eq(channelRevenues.branchId, data.branchId) : undefined,
          data.date ? eq(channelRevenues.date, data.date) : undefined,
        ),
      )
      .orderBy(channelRevenues.channel);

    return result;
  });

// User-parameterized core (ADR-0015). Mirrors the wrapper's requireRole guard.
export async function createChannelRevenueCore(
  user: AppUser,
  data: {
    branchId: string;
    date: string;
    channel: (typeof ORDER_CHANNEL_VALUES)[number];
    amount: number;
    notes?: string;
  },
) {
  await requireOpenPeriod(user);

  if (user.role !== "super_admin" && user.role !== "admin_pusat") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | admin_pusat)`,
    );
  }

  const [revenue] = await db
    .insert(channelRevenues)
    .values({
      branchId: data.branchId,
      date: data.date,
      channel: data.channel,
      amount: data.amount,
      notes: data.notes,
      submittedBy: user.id,
    })
    .returning();

  await logSystemAction(
    user,
    "Create Channel Revenue",
    `Channel revenue Rp${data.amount.toLocaleString()} (${data.channel}) dicatat oleh ${user.name}`,
  );
  await logAudit(user, "revenues", revenue.id, "CREATE", undefined, revenue);

  return revenue;
}

export const createChannelRevenue = createServerFn({ method: "POST" })
  .validator(
    (data: {
      branchId: string;
      date: string;
      channel: (typeof ORDER_CHANNEL_VALUES)[number];
      amount: number;
      notes?: string;
    }) => data,
  )
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "admin_pusat");
    return createChannelRevenueCore(user, data);
  });

// User-parameterized core (ADR-0015). Insert-or-update for the Per Channel
// table's inline Omzet Real inputs: the unique (branch, date, channel) key
// means re-saving a cell updates the input instead of failing. Notes are
// only overwritten when explicitly provided, so a noteless inline save
// never wipes a note written via the Input Revenue modal.
export async function upsertChannelRevenueCore(
  user: AppUser,
  data: {
    branchId: string;
    date: string;
    channel: (typeof ORDER_CHANNEL_VALUES)[number];
    amount: number;
    notes?: string;
  },
) {
  await requireOpenPeriod(user);

  if (user.role !== "super_admin" && user.role !== "admin_pusat") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | admin_pusat)`,
    );
  }
  if (!Number.isInteger(data.amount) || data.amount < 0) {
    throw new Error("Nominal Omzet Real harus bilangan bulat non-negatif");
  }

  // A noteless inline save must never wipe a note written via the modal.
  const updateSet =
    data.notes === undefined
      ? { amount: data.amount, submittedBy: user.id }
      : { amount: data.amount, notes: data.notes, submittedBy: user.id };

  const [revenue] = await db
    .insert(channelRevenues)
    .values({
      branchId: data.branchId,
      date: data.date,
      channel: data.channel,
      amount: data.amount,
      notes: data.notes,
      submittedBy: user.id,
    })
    .onConflictDoUpdate({
      target: [channelRevenues.branchId, channelRevenues.date, channelRevenues.channel],
      set: updateSet,
    })
    .returning();

  await logSystemAction(
    user,
    "Upsert Channel Revenue",
    `Omzet Real ${data.channel} ${data.date} Rp${data.amount.toLocaleString()} disimpan oleh ${user.name}`,
  );
  await logAudit(user, "revenues", revenue.id, "UPDATE", undefined, revenue);

  return revenue;
}

export const upsertChannelRevenue = createServerFn({ method: "POST" })
  .validator(
    (data: {
      branchId: string;
      date: string;
      channel: (typeof ORDER_CHANNEL_VALUES)[number];
      amount: number;
      notes?: string;
    }) => data,
  )
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "admin_pusat");
    return upsertChannelRevenueCore(user, data);
  });

// ─── Manual Expenses ───

export const getManualExpenses = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string; dateFrom?: string; dateTo?: string }) => data)
  .handler(async ({ data }) => {
    await requireRole("super_admin", "admin_pusat");

    const conditions = [];
    if (data.branchId) conditions.push(eq(operationalExpenses.branchId, data.branchId));
    if (data.dateFrom) conditions.push(gte(operationalExpenses.date, data.dateFrom));
    if (data.dateTo) conditions.push(lte(operationalExpenses.date, data.dateTo));

    const result = await db
      .select({
        id: operationalExpenses.id,
        branchId: operationalExpenses.branchId,
        branchName: branches.name,
        date: operationalExpenses.date,
        category: operationalExpenses.category,
        amount: operationalExpenses.amount,
        notes: operationalExpenses.notes,
        createdAt: operationalExpenses.createdAt,
      })
      .from(operationalExpenses)
      .leftJoin(branches, eq(operationalExpenses.branchId, branches.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(operationalExpenses.date));

    return result;
  });

// User-parameterized core (ADR-0015). Mirrors the wrapper's requireRole guard.
export async function createManualExpenseCore(
  user: AppUser,
  data: { branchId: string; date: string; category: string; amount: number; notes?: string },
) {
  await requireOpenPeriod(user);

  if (user.role !== "super_admin" && user.role !== "admin_pusat") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | admin_pusat)`,
    );
  }

  const [expense] = await db
    .insert(operationalExpenses)
    .values({
      branchId: data.branchId,
      date: data.date,
      category: data.category,
      amount: data.amount,
      notes: data.notes,
      submittedBy: user.id,
    })
    .returning();

  await logSystemAction(
    user,
    "Create Manual Expense",
    `Manual expense Rp${data.amount.toLocaleString()} (${data.category}) dicatat oleh ${user.name}`,
  );
  await logAudit(user, "expenses", expense.id, "CREATE", undefined, expense);

  return expense;
}

export const createManualExpense = createServerFn({ method: "POST" })
  .validator(
    (data: { branchId: string; date: string; category: string; amount: number; notes?: string }) =>
      data,
  )
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "admin_pusat");
    return createManualExpenseCore(user, data);
  });

// User-parameterized core (ADR-0015). Mirrors the wrapper's requireRole guard.
export async function deleteManualExpenseCore(user: AppUser, data: { id: string }) {
  await requireOpenPeriod(user);

  if (user.role !== "super_admin" && user.role !== "admin_pusat") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin | admin_pusat)`,
    );
  }

  const [expense] = await db
    .select()
    .from(operationalExpenses)
    .where(eq(operationalExpenses.id, data.id))
    .limit(1);

  if (!expense) {
    throw new Error("Pengeluaran tidak ditemukan");
  }

  await db.delete(operationalExpenses).where(eq(operationalExpenses.id, data.id));

  await logSystemAction(
    user,
    "Delete Manual Expense",
    `Manual expense Rp${expense.amount.toLocaleString()} (${expense.category}) dihapus oleh ${user.name}`,
  );
  await logAudit(user, "expenses", expense.id, "DELETE", expense, undefined);

  return { success: true };
}

export const deleteManualExpense = createServerFn({ method: "POST" })
  .validator((data: { id: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "admin_pusat");
    return deleteManualExpenseCore(user, data);
  });

// ─── Analytics ───

export interface SalesAnalytics {
  channelData: { channel: string; total: number; count: number }[];
  /** The same population as `channelData`, split by order status, so a channel
   *  whose money is still in flight is visible instead of averaged in. Void is
   *  excluded, hence the narrowed type. */
  statusBreakdown: {
    channel: string;
    status: Exclude<OrderStatus, "Void">;
    total: number;
    count: number;
  }[];
  /** Top 10 direct menu sales, kept for the chart. `menuSales` is the full
   *  table and also counts add-on portions sold as recipe-kind modifiers. */
  topSales: { recipeId: string; totalQty: number; totalRevenue: number; name: string }[];
  /** Every menu with sales in the range. `directQty` comes from order items;
   *  `addonQty` comes from recipe-kind modifiers attached to other items, so
   *  a menu sold as an add-on is visible even though it never became an order
   *  item of its own. `directRevenue` is the parent item's price × quantity
   *  (the add-on price is already rolled into it), never a second total. */
  menuSales: {
    recipeId: string;
    name: string;
    category: string | null;
    directQty: number;
    addonQty: number;
    totalQty: number;
    directRevenue: number;
  }[];
  /** Modifier options actually sold, from the sale-time price/cost snapshot
   *  (ADR 0039). Historical rows with no snapshot are intentionally absent. */
  modifierSales: {
    modifierId: string;
    name: string;
    groupName: string | null;
    quantity: number;
    revenue: number;
    hpp: number;
    margin: number;
  }[];
  /** Historical non-exclusion modifier portions without a price snapshot
   *  (pre-ADR-0039). Disclosed so an empty report is not mistaken for a bug. */
  modifierSalesUnknown: number;
  /** Void orders in the same range and branch — excluded from every figure
   *  above, but a total that drops them silently cannot be reconciled. */
  voidOrders: { count: number; amount: number };
  dateRange: { from?: string; to?: string };
}

export interface SalesAnalyticsInput {
  branchId?: string;
  dateFrom?: string;
  dateTo?: string;
  category?: string;
  /** Narrows the live set; unknown values fall back to "all". Void is always out. */
  status?: SalesStatusScope;
}

/** Every status except the terminal pair: what "open" means for a sale. */
const OPEN_ORDER_STATUSES = ORDER_STATUS_VALUES.filter(function (status) {
  return status !== "Void" && status !== "Completed";
});

function salesStatusClause(scope: SalesStatusScope) {
  switch (scope) {
    case "completed":
      return eq(orders.status, "Completed");
    case "open":
      return inArray(orders.status, OPEN_ORDER_STATUSES);
    default:
      return ne(orders.status, "Void");
  }
}

/** User-parameterized core (ADR 0015) so the aggregate is testable without a session. */
export async function getSalesAnalyticsCore(
  user: AppUser,
  data: SalesAnalyticsInput,
): Promise<SalesAnalytics> {
  if (user.role !== "super_admin" && user.role !== "auditor") {
    throw new Error("Forbidden: insufficient role");
  }
  if (data.dateFrom && data.dateTo) {
    validateDateRange(data.dateFrom, data.dateTo, 366);
  } else if (!!data.dateFrom !== !!data.dateTo) {
    throw new Error("Isi tanggal awal dan akhir sekaligus");
  }

  const scope: SalesStatusScope =
    data.status === "completed" || data.status === "open" ? data.status : "all";

  // Void and soft-deleted orders never count as sales; a channel mix that
  // included them overstated both the revenue and the order count. The status
  // scope narrows further so "Pendapatan" can mean settled money rather than
  // every table that has not left yet.
  const branchCondition = await scopedBranchCondition(user, orders.branchId, data.branchId);
  const baseClauses = [
    isNull(orders.deletedAt),
    branchCondition,
    data.dateFrom
      ? sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${data.dateFrom}`
      : undefined,
    data.dateTo
      ? sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${data.dateTo}`
      : undefined,
  ];
  const saleClauses = [...baseClauses, salesStatusClause(scope)];

  const [
    [voidAgg],
    channelData,
    statusBreakdown,
    directSales,
    addonSales,
    modifierSalesRaw,
    modifierSalesUnknownRow,
  ] = await Promise.all([
    // Reported once, under every scope: void is excluded from the population,
    // not filtered by it, so the number never becomes zero just because the
    // operator is looking at completed orders only.
    db
      .select({
        count: sql<number>`COUNT(*)`,
        amount: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
      })
      .from(orders)
      .where(and(...baseClauses, eq(orders.status, "Void"))),

    // Channel distribution
    db
      .select({
        channel: orders.channel,
        total: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
        count: sql<number>`COUNT(*)`,
      })
      .from(orders)
      .where(and(...saleClauses))
      .groupBy(orders.channel),

    // Status composition per channel. Same clauses as the channel mix, so the
    // segments always add up to the donut slice they belong to.
    db
      .select({
        channel: orders.channel,
        status: orders.status,
        total: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
        count: sql<number>`COUNT(*)`,
      })
      .from(orders)
      .where(and(...saleClauses))
      .groupBy(orders.channel, orders.status),

    // Direct menu sales. No limit here: `menuSales` needs every row, and the
    // top-10 chart is just the first ten of this ordered list.
    db
      .select({
        recipeId: orderItems.recipeId,
        totalQty: sql<number>`SUM(${orderItems.quantity})`,
        totalRevenue: sql<number>`COALESCE(SUM(${orderItems.price} * ${orderItems.quantity}), 0)`,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .where(and(...saleClauses))
      .groupBy(orderItems.recipeId)
      .orderBy(sql`SUM(${orderItems.quantity}) DESC`),

    // Add-on menu portions. Recipe-kind modifiers link to another recipe via
    // `modifier_recipes`; they never appear in `order_items`, so without this
    // query an Ice Tea or Miso Sup added to a bowl is invisible in the report.
    // The quantity scales with the parent item (and the link's own quantity),
    // matching how the ingredient resolver deducts it.
    db
      .select({
        recipeId: modifierRecipes.recipeId,
        addonQty: sql<number>`COALESCE(SUM(${orderItems.quantity} * ${modifierRecipes.quantity}), 0)`,
      })
      .from(orderItemModifiers)
      .innerJoin(orderItems, eq(orderItemModifiers.orderItemId, orderItems.id))
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .innerJoin(modifierRecipes, eq(orderItemModifiers.modifierId, modifierRecipes.modifierId))
      .innerJoin(modifiers, eq(orderItemModifiers.modifierId, modifiers.id))
      // An exclusion is not a sold portion. Recipe-kind exclusions (ADR-0014
      // keeps exclusion independent of kind) must not inflate add-on qty.
      .where(and(...saleClauses, eq(modifiers.isExclusion, false)))
      .groupBy(modifierRecipes.recipeId),

    // Modifier revenue/HPP from the frozen snapshot. Only rows with a price
    // snapshot (ADR 0039) are counted; pre-migration rows stay out rather than
    // being priced at today's menu price.
    db
      .select({
        modifierId: orderItemModifiers.modifierId,
        quantity: sql<number>`COALESCE(SUM(${orderItems.quantity}), 0)`,
        revenue: sql<number>`COALESCE(SUM(${orderItemModifiers.priceAtTransaction} * ${orderItems.quantity}), 0)`,
        hpp: sql<number>`COALESCE(SUM(${orderItemModifiers.cogsAtTransaction} * ${orderItems.quantity}), 0)`,
      })
      .from(orderItemModifiers)
      .innerJoin(orderItems, eq(orderItemModifiers.orderItemId, orderItems.id))
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .innerJoin(modifiers, eq(orderItemModifiers.modifierId, modifiers.id))
      .where(
        and(
          ...saleClauses,
          eq(modifiers.isExclusion, false),
          isNotNull(orderItemModifiers.priceAtTransaction),
        ),
      )
      .groupBy(orderItemModifiers.modifierId)
      .orderBy(sql`SUM(${orderItems.quantity}) DESC`),

    // How much of the population the snapshot report cannot see. Kept
    // explicit so a zero-row "Modifier Terjual" on a busy historical range
    // reads as "no snapshot yet", not "no modifiers were sold".
    db
      .select({
        quantity: sql<number>`COALESCE(SUM(${orderItems.quantity}), 0)`,
      })
      .from(orderItemModifiers)
      .innerJoin(orderItems, eq(orderItemModifiers.orderItemId, orderItems.id))
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .innerJoin(modifiers, eq(orderItemModifiers.modifierId, modifiers.id))
      .where(
        and(
          ...saleClauses,
          eq(modifiers.isExclusion, false),
          isNull(orderItemModifiers.priceAtTransaction),
        ),
      ),
  ]);

  // One metadata fetch for every recipe that appears as a direct line or an
  // add-on. `alias` is the POS-facing name; `name` is the fallback.
  const recipeIds = [
    ...new Set([...directSales.map((t) => t.recipeId), ...addonSales.map((t) => t.recipeId)]),
  ];
  const recipeMeta =
    recipeIds.length > 0
      ? await db
          .select({
            id: recipes.id,
            name: recipes.name,
            alias: recipes.alias,
            category: categories.name,
          })
          .from(recipes)
          .leftJoin(categories, eq(recipes.categoryId, categories.id))
          .where(inArray(recipes.id, recipeIds))
      : [];
  const metaById = new Map(recipeMeta.map((r) => [r.id, r]));

  const modifierIds = modifierSalesRaw.map((row) => row.modifierId);
  const modifierMeta =
    modifierIds.length > 0
      ? await db
          .select({
            id: modifiers.id,
            name: modifiers.name,
            alias: modifiers.alias,
            groupName: modifierGroups.name,
          })
          .from(modifiers)
          .leftJoin(modifierGroups, eq(modifiers.modifierGroupId, modifierGroups.id))
          .where(inArray(modifiers.id, modifierIds))
      : [];
  const modifierMetaById = new Map(modifierMeta.map((row) => [row.id, row]));

  const modifierSales = modifierSalesRaw
    .map((row) => {
      const meta = modifierMetaById.get(row.modifierId);
      const revenue = Number(row.revenue);
      const hpp = Number(row.hpp);
      return {
        modifierId: row.modifierId,
        name: meta?.alias ?? meta?.name ?? row.modifierId,
        groupName: meta?.groupName ?? null,
        quantity: Number(row.quantity),
        revenue,
        hpp,
        margin: revenue - hpp,
      };
    })
    .sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name));

  const directById = new Map(directSales.map((t) => [t.recipeId, t]));
  const addonById = new Map(addonSales.map((t) => [t.recipeId, t]));

  const menuSales = recipeIds
    .map((recipeId) => {
      const meta = metaById.get(recipeId);
      const direct = directById.get(recipeId);
      const addon = addonById.get(recipeId);
      const directQty = Number(direct?.totalQty ?? 0);
      const addonQty = Number(addon?.addonQty ?? 0);
      return {
        recipeId,
        name: meta?.alias ?? meta?.name ?? recipeId,
        category: meta?.category ?? null,
        directQty,
        addonQty,
        totalQty: directQty + addonQty,
        directRevenue: Number(direct?.totalRevenue ?? 0),
      };
    })
    .sort((a, b) => b.totalQty - a.totalQty || a.name.localeCompare(b.name));

  // The chart stays a top-10 read of direct sales so its labels stay legible;
  // the full table below uses `menuSales` and includes add-on portions.
  const topSales = directSales.slice(0, 10).map((t) => {
    const meta = metaById.get(t.recipeId);
    return {
      ...t,
      totalQty: Number(t.totalQty),
      totalRevenue: Number(t.totalRevenue),
      name: meta?.alias ?? meta?.name ?? t.recipeId,
    };
  });

  return {
    channelData: channelData.map((c) => ({
      ...c,
      total: Number(c.total),
      count: Number(c.count),
    })),
    statusBreakdown: statusBreakdown.map((row) => ({
      ...row,
      // SAFETY: `saleClauses` excludes Void, so no returned row can carry it.
      status: row.status as Exclude<OrderStatus, "Void">,
      total: Number(row.total),
      count: Number(row.count),
    })),
    topSales,
    menuSales,
    modifierSales,
    modifierSalesUnknown: Number(modifierSalesUnknownRow[0]?.quantity ?? 0),
    voidOrders: {
      count: Number(voidAgg?.count ?? 0),
      amount: Number(voidAgg?.amount ?? 0),
    },
    dateRange: { from: data.dateFrom, to: data.dateTo },
  };
}

export const getSalesAnalytics = createServerFn({ method: "GET" })
  .validator((data: SalesAnalyticsInput) => data)
  .handler(async ({ data }): Promise<SalesAnalytics> => {
    const user = await requireRole("super_admin", "auditor");
    return getSalesAnalyticsCore(user, data);
  });

// ─── Period Control ───

export const getPeriods = createServerFn({ method: "GET" }).handler(async () => {
  await requireAuth();

  const result = await db.select().from(periodLogs).orderBy(desc(periodLogs.openedAt));

  return result;
});

export const getPeriodDetail = createServerFn({ method: "GET" })
  .validator((data: { id: string }) => data)
  .handler(async ({ data }) => {
    await requireRole("super_admin");

    const [period] = await db.select().from(periodLogs).where(eq(periodLogs.id, data.id)).limit(1);

    if (!period) return null;

    const balances = await db
      .select()
      .from(periodBalances)
      .where(eq(periodBalances.periodLogId, data.id));

    return { ...period, balances };
  });

// User-parameterized core (ADR-0015). Mirrors the wrapper's requireRole guard.
export async function openPeriodCore(user: AppUser, data: { periodName: string }) {
  if (user.role !== "super_admin") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin)`,
    );
  }

  // Check if there's an existing open period
  const [existingOpen] = await db
    .select()
    .from(periodLogs)
    .where(eq(periodLogs.status, "Open"))
    .limit(1);

  if (existingOpen) {
    throw new Error("Tutup periode yang sedang aktif terlebih dahulu");
  }

  // Get current inventory as opening balances
  const currentInv = await db.select().from(inventory);

  // The unique partial index `period_one_open` is the authoritative guard: two
  // concurrent opens both pass the check above, and the loser lands here. The
  // header and its opening balances share one transaction, so a failed balance
  // insert cannot leave an open period with no baseline.
  let period: typeof periodLogs.$inferSelect;
  try {
    period = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(periodLogs)
        .values({
          periodName: data.periodName,
          status: "Open",
          openedAt: new Date(),
          openedBy: user.id,
        })
        .returning();

      for (const inv of currentInv) {
        await tx.insert(periodBalances).values({
          periodLogId: created.id,
          branchId: inv.branchId,
          ingredientId: inv.ingredientId,
          balanceType: "opening",
          quantity: inv.quantity,
        });
      }

      return created;
    });
  } catch (err) {
    if (err instanceof DrizzleQueryError && isUniqueViolation(err)) {
      throw new Error("Tutup periode yang sedang aktif terlebih dahulu");
    }
    throw err;
  }

  await logSystemAction(
    user,
    "Open Period",
    `Periode "${data.periodName}" dibuka oleh ${user.name}`,
  );
  await logAudit(user, "periodLogs", period.id, "CREATE", undefined, period);

  return period;
}

export const openPeriod = createServerFn({ method: "POST" })
  .validator((data: { periodName: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin");
    return openPeriodCore(user, data);
  });

// User-parameterized core (ADR-0015). Mirrors the wrapper's requireRole guard.
export async function closePeriodCore(user: AppUser, data: { periodId: string }) {
  if (user.role !== "super_admin") {
    throw new Error(
      `Forbidden: insufficient role (user ${user.id} has role "${user.role}", required: super_admin)`,
    );
  }

  const [period] = await db
    .select()
    .from(periodLogs)
    .where(eq(periodLogs.id, data.periodId))
    .limit(1);

  if (!period) throw new Error("Periode tidak ditemukan");
  const closedStatus = periodLifecycle.assert(period.status, "close", "Periode sudah ditutup");

  // Exhaustive verification checklist
  const checks: { name: string; passed: boolean; message: string }[] = [];

  // 1. Check all SO are approved
  const pendingSO = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(stockOpnames)
    .where(
      and(
        gte(stockOpnames.createdAt, period.openedAt),
        eq(stockOpnames.status, "Under Investigation"),
      ),
    );
  const soPassed = (pendingSO[0]?.count ?? 0) === 0;
  checks.push({
    name: "Stock Opname",
    passed: soPassed,
    message: soPassed
      ? "Semua SO sudah approved"
      : `${pendingSO[0]?.count ?? 0} SO masih Under Investigation`,
  });

  // 2. Check no pending cancel requests
  const pendingCancels = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(cancelRequests)
    .where(eq(cancelRequests.status, "Pending"));
  const cancelPassed = (pendingCancels[0]?.count ?? 0) === 0;
  checks.push({
    name: "Cancel Requests",
    passed: cancelPassed,
    message: cancelPassed
      ? "Tidak ada request cancel pending"
      : `${pendingCancels[0]?.count ?? 0} cancel request pending`,
  });

  // 3. Check no unpaid SCM invoices
  const unpaidInvoices = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(scmInvoices)
    .where(eq(scmInvoices.status, "Unpaid"));
  const invoicePassed = (unpaidInvoices[0]?.count ?? 0) === 0;
  checks.push({
    name: "Invoice SCM",
    passed: invoicePassed,
    message: invoicePassed
      ? "Semua invoice sudah dibayar"
      : `${unpaidInvoices[0]?.count ?? 0} invoice belum dibayar`,
  });

  // 4. Check no negative inventory
  const negativeInv = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(inventory)
    .where(lte(inventory.quantity, 0));
  const negInvPassed = (negativeInv[0]?.count ?? 0) === 0;
  checks.push({
    name: "Stok Negatif",
    passed: negInvPassed,
    message: negInvPassed
      ? "Tidak ada stok negatif"
      : `${negativeInv[0]?.count ?? 0} item stok negatif`,
  });

  // 5. Check waste >5% has investigation comments
  const highWasteNoComment = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(wasteEntries)
    .leftJoin(
      inventory,
      and(
        eq(inventory.branchId, wasteEntries.branchId),
        eq(inventory.ingredientId, wasteEntries.ingredientId),
      ),
    )
    .where(
      and(
        gte(wasteEntries.createdAt, period.openedAt),
        sql`${wasteEntries.investigationNote} IS NULL OR ${wasteEntries.investigationNote} = ''`,
        sql`COALESCE(${inventory.quantity}, 0) > 0`,
        sql`(${wasteEntries.quantity}::float / (${wasteEntries.quantity} + COALESCE(${inventory.quantity}, 0))::float * 100) > 5`,
      ),
    );
  const wastePassed = (highWasteNoComment[0]?.count ?? 0) === 0;
  checks.push({
    name: "Waste Investigation",
    passed: wastePassed,
    message: wastePassed
      ? "Semua waste entry memiliki komentar investigasi"
      : `${highWasteNoComment[0]?.count ?? 0} waste entry tanpa komentar investigasi`,
  });

  // 6. Check no pending stock transfers
  const pendingTransfers = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(stockTransfers)
    .where(
      and(gte(stockTransfers.createdAt, period.openedAt), eq(stockTransfers.status, "In Transit")),
    );
  const transferPassed = (pendingTransfers[0]?.count ?? 0) === 0;
  checks.push({
    name: "Mutasi Stok",
    passed: transferPassed,
    message: transferPassed
      ? "Tidak ada mutasi stok dalam perjalanan"
      : `${pendingTransfers[0]?.count ?? 0} mutasi stok masih In Transit`,
  });

  // 7. Check no SJ still in In Transit
  const pendingSJs = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(deliveryNotes)
    .where(
      and(gte(deliveryNotes.createdAt, period.openedAt), eq(deliveryNotes.status, "In Transit")),
    );
  const sjPassed = (pendingSJs[0]?.count ?? 0) === 0;
  checks.push({
    name: "Surat Jalan",
    passed: sjPassed,
    message: sjPassed
      ? "Tidak ada SJ dalam perjalanan"
      : `${pendingSJs[0]?.count ?? 0} SJ masih In Transit`,
  });

  const allPassed = checks.every((c) => c.passed);

  if (!allPassed) {
    return { success: false, checks, message: "Verifikasi gagal. Perbaiki masalah di atas." };
  }

  // Save closing balances and close the period atomically. The conditional
  // status claim is the single writer: a concurrent close cannot insert a
  // second set of closing balances and then both report success.
  const currentInv = await db.select().from(inventory);
  const updatedPeriod = await db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(periodLogs)
      .set({
        status: closedStatus,
        closedAt: new Date(),
        closedBy: user.id,
      })
      .where(and(eq(periodLogs.id, data.periodId), eq(periodLogs.status, "Open")))
      .returning();
    if (!claimed) throw new Error("Periode sudah ditutup oleh pengguna lain");

    for (const inv of currentInv) {
      await tx.insert(periodBalances).values({
        periodLogId: period.id,
        branchId: inv.branchId,
        ingredientId: inv.ingredientId,
        balanceType: "closing",
        quantity: inv.quantity,
      });
    }

    return claimed;
  });

  // Notify all active users that period is closed
  const allActiveUsers = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.status, "Active"));
  for (const u of allActiveUsers) {
    await db.insert(systemNotifications).values({
      userId: u.id,
      title: "Periode Ditutup",
      message: `Periode "${period.periodName}" telah ditutup oleh ${user.name}`,
      type: "warning",
    });
  }

  await logSystemAction(
    user,
    "Close Period",
    `Periode "${period.periodName}" ditutup oleh ${user.name}`,
  );
  await logAudit(user, "periodLogs", data.periodId, "UPDATE", period, updatedPeriod);

  return { success: true, checks, message: "Periode berhasil ditutup" };
}

export const closePeriod = createServerFn({ method: "POST" })
  .validator((data: { periodId: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin");
    return closePeriodCore(user, data);
  });

export interface HourlyDataPoint {
  hour: number;
  count: number;
  revenue: number;
}

export const getHourlyAnalytics = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string; dateFrom: string; dateTo: string }) => data)
  .handler(async ({ data }): Promise<HourlyDataPoint[]> => {
    await requireRole("super_admin");
    validateDateRange(data.dateFrom, data.dateTo, 31);

    const result = await db
      .select({
        hour: sql<number>`EXTRACT(HOUR FROM (${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta')`,
        count: sql<number>`COUNT(*)`,
        revenue: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
      })
      .from(orders)
      .where(
        and(
          sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${data.dateFrom}`,
          sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${data.dateTo}`,
          data.branchId ? eq(orders.branchId, data.branchId) : undefined,
        ),
      )
      .groupBy(
        sql`EXTRACT(HOUR FROM (${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta')`,
      )
      .orderBy(
        sql`EXTRACT(HOUR FROM (${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta')`,
      );

    return result.map((r) => ({
      hour: Number(r.hour),
      count: Number(r.count),
      revenue: Number(r.revenue),
    }));
  });

/** Filters a printable finance report can be narrowed by. */
export interface FinancePrintFilters {
  dateFrom?: string;
  dateTo?: string;
  branchId?: string;
  channel?: string;
}

/**
 * Printable A4 finance report (HTML + browser print).
 *
 * Deliberately a plain async function rather than a server function: the
 * document is served by `/api/print/finance` as a GET, so the print window can
 * *navigate* to it. A server-function round trip has to survive the framed RPC
 * transport before a single page of paper exists, and on a client whose
 * browser, proxy, or Wi-Fi drops that request the user gets nothing but a bare
 * `TypeError: Failed to fetch` toast — no document, no reason. A navigation is
 * retried by the browser, can be reloaded, and fails visibly in its own window.
 *
 * `printFinancePage` stays below for tabs that were loaded before that switch.
 */
export async function buildFinancePrintHtml(data: FinancePrintFilters): Promise<string> {
  // `channel` arrives from a query string or an RPC payload, so it is
  // re-validated here instead of trusted: anything that is not a real channel
  // means "all channels", exactly like the ledger filter.
  const filters = {
    ...data,
    channel: z.enum(ORDER_CHANNEL_VALUES).optional().catch(undefined).parse(data.channel),
  };
  const user = await requireAuth();

  // The branch id is a query-string value, so the printed report is narrowed to
  // the caller's scope before anything is read or named. Without this an
  // auditor could print another branch's ledger by editing the URL.
  const scope = await scopedBranchIds(user, filters.branchId);
  if (scope) {
    if (scope.length === 0) throw new Error("Akun ini belum punya cabang yang diawasi");
    filters.branchId = filters.branchId ?? (scope.length === 1 ? scope[0] : undefined);
  }

  const summary = await getFinanceSummary({ data: filters });

  // Fetch branch name if branchId provided
  let branchName = "Semua Cabang";
  if (filters.branchId) {
    const [branch] = await db
      .select({ name: branches.name })
      .from(branches)
      .where(eq(branches.id, filters.branchId))
      .limit(1);
    branchName = branch?.name ?? "-";
  }

  // Per-channel period roll-up on the payout basis (ADR 0028) — the same
  // aggregation the ledger and the on-screen Per Channel table use.
  const pnlDays = await getDailyPnlCore(user, {
    branchId: filters.branchId,
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    channel: filters.channel,
  });
  const byChannel = new Map<string, { orderCount: number; omzet: number; hpp: number }>();
  for (const day of pnlDays) {
    for (const line of day.channels) {
      const entry = byChannel.get(line.channel) ?? { orderCount: 0, omzet: 0, hpp: 0 };
      entry.orderCount += line.orderCount;
      entry.omzet += line.omzet;
      entry.hpp += line.hpp;
      byChannel.set(line.channel, entry);
    }
  }
  const adjustment = pnlDays.reduce((s, d) => s + d.adjustment, 0);

  const channelRows = [...byChannel.entries()]
    .map(([channel, ch]) => {
      const gross = ch.omzet - ch.hpp;
      const margin =
        ch.orderCount > 0 && ch.omzet > 0 ? `${((gross / ch.omzet) * 100).toFixed(1)}%` : "0.0%";
      return {
        channel,
        orderCount: ch.orderCount,
        omzet: ch.omzet,
        hpp: ch.hpp,
        gross,
        margin,
      };
    })
    .sort((a, b) => b.omzet - a.omzet);

  const channelTableRows = channelRows
    .map(
      (ch) =>
        `<tr>
          <td>${escapeHtml(orderChannelLabel(ch.channel))}</td>
          <td style="text-align:right;">${ch.orderCount}</td>
          <td style="text-align:right;">${formatRupiah(ch.omzet)}</td>
          <td style="text-align:right;">${formatRupiah(ch.hpp)}</td>
          <td style="text-align:right;">${formatRupiah(ch.gross)}</td>
          <td style="text-align:right;">${ch.margin}</td>
        </tr>`,
    )
    .join("\n");

  const totalChannelMargin =
    summary.orderCount > 0 && summary.omzet !== 0
      ? `${((summary.grossProfit / summary.omzet) * 100).toFixed(1)}%`
      : "0.0%";

  const periodLabel =
    filters.dateFrom || filters.dateTo
      ? `${filters.dateFrom ?? "-"} s.d. ${filters.dateTo ?? "-"}`
      : "Semua Periode";

  const channelFilterLabel = filters.channel ? orderChannelLabel(filters.channel) : "Semua Channel";

  const gpClass = summary.grossProfit >= 0 ? "green" : "red";
  const gpSign = summary.grossProfit >= 0 ? "" : "-";
  const opClass = summary.operatingProfit >= 0 ? "green" : "red";
  const opSign = summary.operatingProfit >= 0 ? "" : "-";

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Laporan Keuangan</title>
<style>
  @page { size: A4; margin: 1.5cm; }
  body { font-family: 'Helvetica', 'Arial', sans-serif; font-size: 10pt; color: #000; margin: 0; padding: 0; }
  .header { border-bottom: 2px solid #000; padding-bottom: 8pt; margin-bottom: 16pt; }
  .title { font-size: 18pt; font-weight: bold; }
  .subtitle { font-size: 9pt; color: #555; margin-top: 2pt; }
  .cards { display: flex; flex-wrap: wrap; gap: 12pt; margin-bottom: 16pt; }
  .card { border: 1px solid #ddd; border-radius: 4pt; padding: 10pt 14pt; flex: 1; min-width: 140pt; }
  .card-label { font-size: 8pt; color: #888; text-transform: uppercase; letter-spacing: 0.5pt; }
  .card-value { font-size: 14pt; font-weight: bold; margin-top: 4pt; }
  .card-value.green { color: #16a34a; }
  .card-value.red { color: #dc2626; }
  .section-title { font-size: 12pt; font-weight: bold; margin-top: 20pt; margin-bottom: 8pt; border-bottom: 1px solid #eee; padding-bottom: 4pt; }
  table { width: 100%; border-collapse: collapse; margin-top: 8pt; }
  th { background: #f0f0f0; font-weight: bold; padding: 6pt 8pt; border: 1px solid #ccc; text-align: left; font-size: 9pt; }
  td { padding: 5pt 8pt; border: 1px solid #ddd; font-size: 9pt; }
  .summary-table { margin-top: 16pt; }
  .summary-table td.label { font-weight: bold; padding: 4pt 8pt; border: none; }
  .summary-table td.value { text-align: right; font-weight: bold; padding: 4pt 8pt; border: none; }
  .footer { position: fixed; bottom: 0; left: 0; right: 0; text-align: center; font-size: 8pt; color: #999; padding: 8pt; border-top: 1px solid #eee; }
</style>
</head><body>
<div class="header">
  <div class="title">Laporan Keuangan</div>
  <div class="subtitle">Omoiyari POS</div>
  <div style="margin-top: 8pt; font-size: 10pt;">
    <div><strong>Periode:</strong> ${escapeHtml(periodLabel)}</div>
    <div><strong>Cabang:</strong> ${escapeHtml(branchName)}</div>
    <div><strong>Channel:</strong> ${escapeHtml(channelFilterLabel)}</div>
  </div>
</div>

<div class="cards">
  <div class="card">
    <div class="card-label">Total Penjualan (Gross)</div>
    <div class="card-value green">${formatRupiah(summary.totalSales)}</div>
  </div>
  <div class="card">
    <div class="card-label">HPP</div>
    <div class="card-value red">${formatRupiah(summary.totalCogs)}</div>
  </div>
  <div class="card">
    <div class="card-label">Omzet</div>
    <div class="card-value green">${formatRupiah(summary.omzet)}</div>
  </div>
  <div class="card">
    <div class="card-label">Gross Profit</div>
    <div class="card-value ${gpClass}">${gpSign}${formatRupiah(Math.abs(summary.grossProfit))}</div>
  </div>
  <div class="card">
    <div class="card-label">Operating Profit</div>
    <div class="card-value ${opClass}">${opSign}${formatRupiah(Math.abs(summary.operatingProfit))}</div>
  </div>
</div>

<div class="section-title">Total Pesanan: ${summary.orderCount}${summary.voidCount > 0 ? ` (void: ${summary.voidCount})` : ""}</div>

<div class="section-title">Rincian per Channel</div>
<table>
<thead><tr>
  <th>Channel</th>
  <th style="text-align:right;width:60pt;">Pesanan</th>
  <th style="text-align:right;width:90pt;">Omzet</th>
  <th style="text-align:right;width:90pt;">HPP</th>
  <th style="text-align:right;width:90pt;">Gross Profit</th>
  <th style="text-align:right;width:50pt;">Margin</th>
</tr></thead>
<tbody>
${channelTableRows}
${adjustment !== 0 ? `<tr><td>Penyesuaian harian</td><td style="text-align:right;">—</td><td style="text-align:right;">${formatRupiah(adjustment)}</td><td style="text-align:right;">—</td><td style="text-align:right;">${formatRupiah(adjustment)}</td><td style="text-align:right;">—</td></tr>` : ""}
<tr style="font-weight:bold;background:#f7f7f7;">
  <td>Total</td>
  <td style="text-align:right;">${summary.orderCount}</td>
  <td style="text-align:right;">${formatRupiah(summary.omzet)}</td>
  <td style="text-align:right;">${formatRupiah(summary.totalCogs)}</td>
  <td style="text-align:right;">${formatRupiah(summary.grossProfit)}</td>
  <td style="text-align:right;">${totalChannelMargin}</td>
</tr>
</tbody>
</table>
<p style="font-size:8pt;color:#666;">Omzet per channel = nominal payout yang diinput (Input Revenue); bila belum diinput, dipakai net penjualan POS. HPP = COGS POS per channel.</p>

<table class="summary-table">
  <tr><td class="label">Total Penjualan (Gross)</td><td class="value">${formatRupiah(summary.totalSales)}</td></tr>
  <tr><td class="label">Diskon Merchant</td><td class="value">-${formatRupiah(summary.totalMerchantDiscount)}</td></tr>
  <tr><td class="label">MDR (model)</td><td class="value">-${formatRupiah(summary.totalMdr)}</td></tr>
  <tr><td class="label">Net Sales POS (model, audit)</td><td class="value">${formatRupiah(summary.netSales)}</td></tr>
  <tr><td class="label">Omzet (basis payout)</td><td class="value">${formatRupiah(summary.omzet)}</td></tr>
  ${summary.adjustment !== 0 ? `<tr><td class="label">Penyesuaian harian</td><td class="value">${formatRupiah(summary.adjustment)}</td></tr>` : ""}
  ${summary.manualRevenue > 0 ? `<tr><td class="label">Pendapatan Manual (memo, tidak masuk omzet)</td><td class="value">${formatRupiah(summary.manualRevenue)}</td></tr>` : ""}
  <tr><td class="label">HPP</td><td class="value">-${formatRupiah(summary.totalCogs)}</td></tr>
  <tr><td class="label" style="color: ${gpClass};">Gross Profit</td><td class="value" style="color: ${gpClass};">${gpSign}${formatRupiah(Math.abs(summary.grossProfit))}</td></tr>
  <tr><td class="label">Beban Operasional</td><td class="value">-${formatRupiah(summary.manualExpenses)}</td></tr>
  <tr><td class="label" style="color: ${opClass};">Operating Profit</td><td class="value" style="color: ${opClass};">${opSign}${formatRupiah(Math.abs(summary.operatingProfit))}</td></tr>
</table>

<div class="footer">Dicetak dari Omoiyari POS — ${new Date().toLocaleDateString("id-ID", { timeZone: "Asia/Jakarta" })}</div>
<script>window.onload = function() { window.print(); };</script>
</body></html>`;

  return html;
}

/**
 * Server-function wrapper over `buildFinancePrintHtml`.
 *
 * Nothing in the app calls it any more — the Cetak PDF button navigates to
 * `/api/print/finance` instead. It stays registered so a tab that was already
 * open when the print document moved can still print, and it costs one thin
 * handler to keep.
 */
export const printFinancePage = createServerFn({ method: "GET" })
  .validator((data: FinancePrintFilters) => data)
  .handler(async ({ data }) => ({ html: await buildFinancePrintHtml(data) }));

// ─── Pencatatan Manual Functions ───

export interface RecipeHpp {
  id: string;
  name: string;
  code: string;
  basePrice: number;
  totalCogs: number;
}

export const getRecipesWithHpp = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string }) => data)
  .handler(async ({ data: _data }): Promise<RecipeHpp[]> => {
    // Data Penjualan's create/edit form is open to Admin Pusat too; the recipe
    // list is the form's menu picker, not a finance-only report.
    await requireRole("super_admin", "admin_pusat");

    const result = await db
      .select({
        id: recipes.id,
        name: recipes.name,
        code: recipes.code,
        basePrice: recipes.basePrice,
        totalCogs: recipes.totalCogs,
      })
      .from(recipes)
      .where(eq(recipes.status, "Active"))
      .orderBy(recipes.name);

    return result.map((r) => ({
      ...r,
      basePrice: Number(r.basePrice),
      totalCogs: Number(r.totalCogs),
    }));
  });

export interface EmployeeMealSummary {
  staffName: string;
  ingredientName: string;
  quantity: number;
  valuation: number;
}

export const getEmployeeMealSummary = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string; dateFrom?: string; dateTo?: string }) => data)
  .handler(async ({ data }): Promise<EmployeeMealSummary[]> => {
    await requireRole("super_admin");

    const conditions = [
      eq(wasteEntries.category, "Beban Makan"),
      eq(wasteEntries.status, "Active"),
    ];
    if (data.branchId) conditions.push(eq(wasteEntries.branchId, data.branchId));
    if (data.dateFrom)
      conditions.push(
        sql`DATE((${wasteEntries.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${data.dateFrom}`,
      );
    if (data.dateTo)
      conditions.push(
        sql`DATE((${wasteEntries.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${data.dateTo}`,
      );

    const result = await db
      .select({
        staffName: wasteEntries.staffName,
        ingredientName: ingredients.name,
        quantity: wasteEntries.quantity,
        valuation: wasteEntries.valuation,
      })
      .from(wasteEntries)
      .leftJoin(ingredients, eq(wasteEntries.ingredientId, ingredients.id))
      .where(and(...conditions));

    return result.map((r) => ({
      staffName: r.staffName ?? "Unknown",
      ingredientName: r.ingredientName ?? "Unknown",
      quantity: Number(r.quantity),
      valuation: Number(r.valuation),
    }));
  });

export interface ExpenseByCategory {
  category: string;
  total: number;
  items: { id: string; date: string; notes: string | null; amount: number }[];
}

export const getExpensesByCategory = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string; dateFrom?: string; dateTo?: string }) => data)
  .handler(async ({ data }): Promise<ExpenseByCategory[]> => {
    await requireRole("super_admin");

    const conditions = [];
    if (data.branchId) conditions.push(eq(operationalExpenses.branchId, data.branchId));
    if (data.dateFrom) conditions.push(gte(operationalExpenses.date, data.dateFrom));
    if (data.dateTo) conditions.push(lte(operationalExpenses.date, data.dateTo));

    const result = await db
      .select({
        id: operationalExpenses.id,
        category: operationalExpenses.category,
        amount: operationalExpenses.amount,
        date: operationalExpenses.date,
        notes: operationalExpenses.notes,
      })
      .from(operationalExpenses)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(operationalExpenses.category, operationalExpenses.date);

    const grouped = new Map<string, ExpenseByCategory>();
    for (const row of result) {
      const existing = grouped.get(row.category);
      if (existing) {
        existing.total += Number(row.amount);
        existing.items.push({
          id: row.id,
          date: row.date,
          notes: row.notes,
          amount: Number(row.amount),
        });
      } else {
        grouped.set(row.category, {
          category: row.category,
          total: Number(row.amount),
          items: [
            {
              id: row.id,
              date: row.date,
              notes: row.notes,
              amount: Number(row.amount),
            },
          ],
        });
      }
    }

    return Array.from(grouped.values());
  });

export interface PencatatanManualSummary {
  biayaMakanStaff: number;
  biayaOperasional: number;
  biayaGaji: number;
  biayaListrikAir: number;
  biayaWifi: number;
  biayaSewa: number;
  total: number;
  hpp: number;
  piutangPenjualan: number;
  profitMargin: number;
  nettProfit: number;
  biayaFranchise: number;
  christopher: number;
  pusat: number;
}

export interface PencatatanManualSummaryInput {
  branchId?: string;
  dateFrom?: string;
  dateTo?: string;
  christopher?: number;
}

export const getPencatatanManualSummary = createServerFn({ method: "GET" })
  .validator((data: PencatatanManualSummaryInput) => data)
  .handler(async ({ data }): Promise<PencatatanManualSummary> => {
    const user = await requireRole("super_admin");
    return getPencatatanManualSummaryCore(user, data);
  });

/** User-parameterized core (ADR 0015) so the summary is testable without a session. */
export async function getPencatatanManualSummaryCore(
  user: AppUser,
  data: PencatatanManualSummaryInput,
): Promise<PencatatanManualSummary> {
  if (user.role !== "super_admin") {
    throw new Error(`Forbidden: insufficient role (user ${user.id} has role "${user.role}")`);
  }

  // Get expenses by category
  const expenseConditions = [];
  if (data.branchId) expenseConditions.push(eq(operationalExpenses.branchId, data.branchId));
  if (data.dateFrom) expenseConditions.push(gte(operationalExpenses.date, data.dateFrom));
  if (data.dateTo) expenseConditions.push(lte(operationalExpenses.date, data.dateTo));

  const expenses = await db
    .select({
      category: operationalExpenses.category,
      total: sql<number>`COALESCE(SUM(${operationalExpenses.amount}), 0)`,
    })
    .from(operationalExpenses)
    .where(expenseConditions.length > 0 ? and(...expenseConditions) : undefined)
    .groupBy(operationalExpenses.category);

  const expenseBuckets = {
    Gaji: 0,
    ListrikAir: 0,
    Wifi: 0,
    Sewa: 0,
    Operasional: 0,
  } satisfies Record<ExpenseBucket, number>;
  for (const row of expenses) {
    expenseBuckets[classifyExpenseCategory(row.category)] += Number(row.total);
  }

  // Get employee meal total from waste. Cancelled entries are reversed
  // (stock restored, no expense left), so they must not count as staff
  // benefit. Soft-deleted rows intentionally keep their stock/cost effect.
  const wasteConditions = [
    eq(wasteEntries.category, "Beban Makan"),
    eq(wasteEntries.status, "Active"),
  ];
  if (data.branchId) wasteConditions.push(eq(wasteEntries.branchId, data.branchId));
  if (data.dateFrom)
    wasteConditions.push(
      sql`DATE((${wasteEntries.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${data.dateFrom}`,
    );
  if (data.dateTo)
    wasteConditions.push(
      sql`DATE((${wasteEntries.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${data.dateTo}`,
    );

  const [wasteResult] = await db
    .select({ total: sql<number>`COALESCE(SUM(${wasteEntries.valuation}), 0)` })
    .from(wasteEntries)
    .where(and(...wasteConditions));

  // Get order totals
  const orderConditions = [];
  if (data.branchId) orderConditions.push(eq(orders.branchId, data.branchId));
  if (data.dateFrom)
    orderConditions.push(
      sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${data.dateFrom}`,
    );
  if (data.dateTo)
    orderConditions.push(
      sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${data.dateTo}`,
    );

  const [orderResult] = await db
    .select({
      totalCogs: sql<number>`COALESCE(SUM(${orders.totalCogs}), 0)`,
      totalAmount: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
    })
    .from(orders)
    .where(orderConditions.length > 0 ? and(...orderConditions) : undefined);

  const biayaMakanStaff = Number(wasteResult?.total ?? 0);
  const biayaOperasional = expenseBuckets.Operasional;
  const biayaGaji = expenseBuckets.Gaji;
  const biayaListrikAir = expenseBuckets.ListrikAir;
  const biayaWifi = expenseBuckets.Wifi;
  const biayaSewa = expenseBuckets.Sewa;
  const total =
    biayaMakanStaff + biayaOperasional + biayaGaji + biayaListrikAir + biayaWifi + biayaSewa;

  const hpp = Number(orderResult?.totalCogs ?? 0);
  const piutangPenjualan = Number(orderResult?.totalAmount ?? 0);
  const profitMargin = piutangPenjualan - hpp;
  const nettProfit = profitMargin - total;
  const biayaFranchise = piutangPenjualan * 0.05;
  const christopher = data.christopher ?? 0;
  const pusat = nettProfit - biayaFranchise - christopher;

  return {
    biayaMakanStaff,
    biayaOperasional,
    biayaGaji,
    biayaListrikAir,
    biayaWifi,
    biayaSewa,
    total,
    hpp,
    piutangPenjualan,
    profitMargin,
    nettProfit,
    biayaFranchise,
    christopher,
    pusat,
  };
}

/**
 * Save fixed costs (Gaji, ListrikAir, Wifi, Sewa) for a branch + month.
 * Deletes existing entries in that category/date range and creates a single new one.
 */
// User-parameterized core (ADR-0015). Mirrors the wrapper's auth (any
// authenticated user may save fixed costs — no role guard).
export async function saveFixedCostsCore(
  user: AppUser,
  data: {
    branchId: string;
    dateFrom: string;
    dateTo: string;
    gaji: number;
    listrikAir: number;
    wifi: number;
    sewa: number;
  },
) {
  await requireOpenPeriod(user);

  const categories = [
    { category: "Gaji", value: data.gaji },
    { category: "ListrikAir", value: data.listrikAir },
    { category: "Wifi", value: data.wifi },
    { category: "Sewa", value: data.sewa },
  ];

  for (const cat of categories) {
    // Delete existing entries for this category + branch + date range
    await db
      .delete(operationalExpenses)
      .where(
        and(
          eq(operationalExpenses.branchId, data.branchId),
          eq(operationalExpenses.category, cat.category),
          gte(operationalExpenses.date, data.dateFrom),
          lte(operationalExpenses.date, data.dateTo),
        ),
      );

    // Create new entry if value > 0
    if (cat.value > 0) {
      await db.insert(operationalExpenses).values({
        branchId: data.branchId,
        category: cat.category,
        amount: cat.value,
        date: data.dateFrom,
        notes: cat.category,
        submittedBy: user.id,
      });
    }
  }

  return { success: true };
}

export const saveFixedCosts = createServerFn({ method: "POST" })
  .validator(
    (data: {
      branchId: string;
      dateFrom: string;
      dateTo: string;
      gaji: number;
      listrikAir: number;
      wifi: number;
      sewa: number;
    }) => data,
  )
  .handler(async ({ data }) => {
    const user = await requireAuth();
    return saveFixedCostsCore(user, data);
  });
