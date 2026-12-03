/* oxlint-disable anti-slop/no-console -- effects log progress; not assertions */
/**
 * Finance flows full-flow integration test.
 *
 * Drives the real user-parameterized cores from `finance.ts`
 * (`openPeriodCore`, `closePeriodCore`, `createManualRevenueCore`,
 * `createChannelRevenueCore`, `createManualExpenseCore`,
 * `deleteManualExpenseCore`, `upsertDailyOverrideCore`, `saveFixedCostsCore`)
 * against the local dockerized test Postgres. Each core re-mirrors its
 * wrapper's `requireRole` guard (super_admin, or super_admin | admin_pusat for
 * manual expenses; saveFixedCosts has no role guard), so wrong-role rejection
 * and the period close verification are exercised.
 *
 * Lifecycles:
 *  - Period: open (snapshots opening balances) → close (runs a 7-check audit,
 *    saves closing balances, notifies active users). Cannot open over an open
 *    period; cannot close an already-closed period.
 *  - Manual entries: manual revenue (+ brand breakdown), channel revenue,
 *    manual expense create/delete, daily-override upsert, fixed-costs save.
 *
 * Isolation: cores hit `#/lib/server/db` (mocked), tables TRUNCATE-d between
 * tests (period_logs / revenues / expenses cascade off branches / users).
 *
 * Run:
 *   TEST_DATABASE_URL=postgresql://omoiyari_test:omoiyari_test@localhost:5433/omoiyari_pos_test DATABASE_URL= vp test run src/lib/server/finance-flow.integration.test.ts
 */

import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { eq, and } from "drizzle-orm";
import * as schema from "#/db/schema";
import { getTestDatabaseUrl } from "./test-database";
import type { TestDb } from "./integration-test-harness";
import { setupFlowHarness } from "./integration-test-harness";
import type { AppUser, UserRole } from "./auth";

const testDatabaseUrl = getTestDatabaseUrl();
const hasTestDatabaseUrl = Boolean(testDatabaseUrl);

const dbHolder = vi.hoisted(() => ({
  // SAFETY: setupFlowHarness(dbHolder) assigns dbHolder.db in beforeAll before any test reads it.
  db: undefined as TestDb | undefined,
}));

vi.mock("#/lib/server/db", () => ({
  get db() {
    if (!dbHolder.db) throw new Error("db holder not initialized — beforeAll must run first");
    return dbHolder.db;
  },
}));

vi.mock("#/lib/server/auth", () => ({
  requireAuth: async () => {
    throw new Error("requireAuth should not be called — cores receive an explicit user");
  },
  requireRole: async () => {
    throw new Error("requireRole should not be called — cores receive an explicit user");
  },
  getCurrentUserRaw: async () => null,
}));

setupFlowHarness(dbHolder);

let db: TestDb;
let financeApi: typeof import("./finance");
let seedCounter = 0;

function uniq(prefix: string): string {
  return `${prefix}-${seedCounter++}-${crypto.randomUUID().slice(0, 8)}`;
}

async function seedUser(role: UserRole): Promise<AppUser> {
  const id = crypto.randomUUID();
  await db.insert(schema.users).values({
    id,
    name: `ITS ${role}`,
    email: `its-${id}@finance.test`,
    role,
  });
  return { id, email: `its-${id}@finance.test`, name: `ITS ${role}`, role, status: "Active" };
}

async function seedBranch(): Promise<string> {
  const [row] = await db
    .insert(schema.branches)
    .values({ code: uniq("BR"), name: "Cabang", location: "Jakarta", type: "Outlet" })
    .returning({ id: schema.branches.id });
  return row.id;
}

async function seedIngredient(branchId: string): Promise<string> {
  const [row] = await db
    .insert(schema.ingredients)
    .values({
      code: uniq("ING"),
      name: "Bahan",
      category: "Fresh",
      skuType: "RM",
      purchaseUnit: "kg",
      stockUnit: "kg",
      conversionFactor: 1,
      averageCost: 1000,
    })
    .returning({ id: schema.ingredients.id });
  await db.insert(schema.inventory).values({ branchId, ingredientId: row.id, quantity: 50 });
  return row.id;
}

async function periodStatus(id: string): Promise<string | null> {
  const [row] = await db
    .select({ status: schema.periodLogs.status })
    .from(schema.periodLogs)
    .where(eq(schema.periodLogs.id, id))
    .limit(1);
  return row?.status ?? null;
}

async function openingBalanceCount(periodId: string): Promise<number> {
  const rows = await db
    .select({ id: schema.periodBalances.id })
    .from(schema.periodBalances)
    .where(
      and(
        eq(schema.periodBalances.periodLogId, periodId),
        eq(schema.periodBalances.balanceType, "opening"),
      ),
    );
  return rows.length;
}

beforeAll(async () => {
  if (!hasTestDatabaseUrl) return;
  // SAFETY: guarded by hasTestDatabaseUrl; when the test DB is absent beforeAll returns early and every test is skipped, so db is never read unset.
  db = dbHolder.db as TestDb;
  financeApi = await import("./finance");
});

describe("Finance — period lifecycle via the real server-function cores", () => {
  it.skipIf(!hasTestDatabaseUrl)(
    "open (snapshots opening balances) → close (runs the 7-check audit)",
    async () => {
      const superAdmin = await seedUser("super_admin");
      const branchId = await seedBranch();
      await seedIngredient(branchId); // creates one inventory row → one opening balance

      // 1. Open — writes an Open period + opening balance snapshot
      const period = await financeApi.openPeriodCore(superAdmin, {
        periodName: "Juli 2026",
      });
      expect(period.status).toBe("Open");
      expect(await periodStatus(period.id)).toBe("Open");
      expect(await openingBalanceCount(period.id)).toBe(1); // one inventory row

      // Cannot open a second period while one is open
      await expect(
        financeApi.openPeriodCore(superAdmin, { periodName: "Agustus 2026" }),
      ).rejects.toThrow("Tutup periode yang sedang aktif terlebih dahulu");

      // 2. Close — 7 checks pass (no SO/invoices/cancels/waste/transfers/SJ in a
      //    clean DB), closing balances saved, period marked Closed.
      const closed = await financeApi.closePeriodCore(superAdmin, { periodId: period.id });
      expect(closed.success).toBe(true);
      expect(closed.checks).toHaveLength(7);
      expect(closed.checks.every((c: { passed: boolean }) => c.passed)).toBe(true);
      expect(await periodStatus(period.id)).toBe("Closed");

      // Closing again refused
      await expect(financeApi.closePeriodCore(superAdmin, { periodId: period.id })).rejects.toThrow(
        "Periode sudah ditutup",
      );

      // Closing a missing period refused
      await expect(
        financeApi.closePeriodCore(superAdmin, { periodId: crypto.randomUUID() }),
      ).rejects.toThrow("Periode tidak ditemukan");
    },
  );

  it.skipIf(!hasTestDatabaseUrl)(
    "a closed period locks non-super-admin writes; super_admin may still write",
    async () => {
      const superAdmin = await seedUser("super_admin");
      const adminPusat = await seedUser("admin_pusat");
      const branchId = await seedBranch();

      const period = await financeApi.openPeriodCore(superAdmin, { periodName: "Locked 2026" });
      await financeApi.closePeriodCore(superAdmin, { periodId: period.id });

      const revenue = { branchId, date: "2026-08-01", amount: 25_000 };

      // Non-super-admin write refused before it reaches the row.
      await expect(financeApi.createManualRevenueCore(adminPusat, revenue)).rejects.toThrow(
        "Periode sedang ditutup. Hanya Super Admin yang dapat mengedit.",
      );

      // Super Admin is the documented emergency override (FRD §4.1).
      const created = await financeApi.createManualRevenueCore(superAdmin, revenue);
      expect(created.amount).toBe(25_000);
    },
  );

  it.skipIf(!hasTestDatabaseUrl)(
    "open-period snaps opening balances from current inventory",
    async () => {
      const superAdmin = await seedUser("super_admin");
      const branchId = await seedBranch();
      await seedIngredient(branchId);
      await seedIngredient(branchId); // two inventory rows total

      const period = await financeApi.openPeriodCore(superAdmin, { periodName: "Periode X" });
      expect(await openingBalanceCount(period.id)).toBe(2);
    },
  );
});

describe("Finance — manual entries via the real server-function cores", () => {
  it.skipIf(!hasTestDatabaseUrl)(
    "manual revenue (with brand breakdown), channel revenue, manual expense create/delete, daily override, fixed costs",
    async () => {
      const superAdmin = await seedUser("super_admin");
      const branchId = await seedBranch();
      const [brandRow] = await db
        .insert(schema.brands)
        .values({ code: uniq("BRAND"), name: "Partner", status: "Active" })
        .returning({ id: schema.brands.id });
      const brandId = brandRow.id;

      // Manual revenue + brand breakdown
      const revenue = await financeApi.createManualRevenueCore(superAdmin, {
        branchId,
        date: "2026-07-01",
        amount: 500000,
        notes: "tunai masuk",
        brandBreakdown: [{ brandId, amount: 300000 }],
      });
      expect(revenue.amount).toBe(500000);
      const brk = await db
        .select()
        .from(schema.manualRevenueBrandBreakdowns)
        .where(eq(schema.manualRevenueBrandBreakdowns.manualRevenueId, revenue.id));
      expect(brk).toHaveLength(1);
      expect(brk[0].amount).toBe(300000);

      // Channel revenue
      const ch = await financeApi.createChannelRevenueCore(superAdmin, {
        branchId,
        date: "2026-07-01",
        channel: "Gofood",
        amount: 250000,
        notes: "gofood",
      });
      expect(ch.channel).toBe("Gofood");
      expect(ch.amount).toBe(250000);

      // Manual expense create + delete
      const expense = await financeApi.createManualExpenseCore(superAdmin, {
        branchId,
        date: "2026-07-01",
        category: "Operasional",
        amount: 100000,
        notes: "listrik",
      });
      expect(expense.amount).toBe(100000);

      const del = await financeApi.deleteManualExpenseCore(superAdmin, { id: expense.id });
      expect(del.success).toBe(true);
      const gone = await db
        .select({ id: schema.operationalExpenses.id })
        .from(schema.operationalExpenses)
        .where(eq(schema.operationalExpenses.id, expense.id))
        .limit(1);
      expect(gone).toHaveLength(0);

      // Deleting a missing expense refused
      await expect(
        financeApi.deleteManualExpenseCore(superAdmin, { id: crypto.randomUUID() }),
      ).rejects.toThrow("Pengeluaran tidak ditemukan");

      // Daily override upsert (create then update)
      await financeApi.upsertDailyOverrideCore(superAdmin, {
        branchId,
        date: "2026-07-01",
        field: "omzet_adjustment",
        value: 900000,
      });
      await financeApi.upsertDailyOverrideCore(superAdmin, {
        branchId,
        date: "2026-07-01",
        field: "omzet_adjustment",
        value: 950000,
      });
      const [override] = await db
        .select()
        .from(schema.dailyOverrides)
        .where(
          and(
            eq(schema.dailyOverrides.branchId, branchId),
            eq(schema.dailyOverrides.date, "2026-07-01"),
          ),
        );
      expect(override.value).toBe(950000); // upserted, not duplicated

      // Fixed costs save (four categories; zero-value ones produce no rows)
      await financeApi.saveFixedCostsCore(superAdmin, {
        branchId,
        dateFrom: "2026-07-01",
        dateTo: "2026-07-31",
        gaji: 5_000_000,
        listrikAir: 0,
        wifi: 0,
        sewa: 1_000_000,
      });
      const fixed = await db
        .select({ category: schema.operationalExpenses.category })
        .from(schema.operationalExpenses)
        .where(eq(schema.operationalExpenses.branchId, branchId));
      const cats = fixed.map((f) => f.category);
      expect(cats).toContain("Gaji");
      expect(cats).toContain("Sewa");
      expect(cats).not.toContain("ListrikAir");
    },
  );
});

describe("Finance — wrong-role negatives", () => {
  it.skipIf(!hasTestDatabaseUrl)(
    "period mutations require super_admin; revenue/override mutations allow admin_pusat",
    async () => {
      const adminPusat = await seedUser("admin_pusat");
      const branchAdmin = await seedUser("branch_admin");
      const branchId = await seedBranch();

      await expect(financeApi.openPeriodCore(adminPusat, { periodName: "P" })).rejects.toThrow(
        "Forbidden: insufficient role",
      );
      await expect(financeApi.openPeriodCore(branchAdmin, { periodName: "P" })).rejects.toThrow(
        "Forbidden: insufficient role",
      );

      for (const wrong of [branchAdmin]) {
        await expect(
          financeApi.createManualRevenueCore(wrong, {
            branchId,
            date: "2026-07-01",
            amount: 1000,
          }),
        ).rejects.toThrow("Forbidden: insufficient role");
        await expect(
          financeApi.createChannelRevenueCore(wrong, {
            branchId,
            date: "2026-07-01",
            channel: "Dine-in",
            amount: 1000,
          }),
        ).rejects.toThrow("Forbidden: insufficient role");
        await expect(
          financeApi.upsertDailyOverrideCore(wrong, {
            branchId,
            date: "2026-07-01",
            field: "omzet_adjustment",
            value: 1,
          }),
        ).rejects.toThrow("Forbidden: insufficient role");
      }

      // Revenue/override mutations allow admin_pusat (same guard as expenses)
      const revenue = await financeApi.createManualRevenueCore(adminPusat, {
        branchId,
        date: "2026-07-01",
        amount: 1000,
      });
      expect(revenue.amount).toBe(1000);
      const channelRevenue = await financeApi.createChannelRevenueCore(adminPusat, {
        branchId,
        date: "2026-07-01",
        channel: "Dine-in",
        amount: 1000,
      });
      expect(channelRevenue.amount).toBe(1000);
      const override = await financeApi.upsertDailyOverrideCore(adminPusat, {
        branchId,
        date: "2026-07-01",
        field: "omzet_adjustment",
        value: 1,
      });
      expect(override.success).toBe(true);

      // Manual expenses allow admin_pusat too
      const expense = await financeApi.createManualExpenseCore(adminPusat, {
        branchId,
        date: "2026-07-01",
        category: "Gaji",
        amount: 1000,
      });
      expect(expense.amount).toBe(1000);

      // branch_admin refused for expenses
      await expect(
        financeApi.createManualExpenseCore(branchAdmin, {
          branchId,
          date: "2026-07-01",
          category: "Gaji",
          amount: 1000,
        }),
      ).rejects.toThrow("Forbidden: insufficient role");

      // saveFixedCosts has no role guard (any authenticated user)
      const ok = await financeApi.saveFixedCostsCore(branchAdmin, {
        branchId,
        dateFrom: "2026-07-01",
        dateTo: "2026-07-31",
        gaji: 0,
        listrikAir: 0,
        wifi: 0,
        sewa: 0,
      });
      expect(ok.success).toBe(true);

      // No period leaked from rejected opens
      expect(await db.select().from(schema.periodLogs)).toHaveLength(0);
    },
  );
});

describe("Finance — Rincian Stok Keluar splits usage by source", () => {
  // The panel's total is every ledger OUT in the period, so it is legitimately
  // larger than sales (production, waste, SO adjustments all draw ingredients
  // with no sale behind them). This pins the per-source split so that claim is
  // checkable, and pins the notes→source classification that produces it.
  it.skipIf(!hasTestDatabaseUrl)(
    "classifies each ledger OUT source and the parts always sum to the total",
    async () => {
      const admin = await seedUser("super_admin");
      const branchId = await seedBranch();
      const ingredientId = await seedIngredient(branchId);

      // One OUT row per notes tag the writers actually use.
      // notes is nullable on the table, so a NULL tag is a real case, not a cast.
      const movements: { notes: string | null; quantity: number; reference?: string }[] = [
        { notes: "POS Order abcd1234", quantity: 10 },
        { notes: "Void re-deduct exclusion: abcd1234", quantity: 2 },
        { notes: "Data Penjualan ef567890", quantity: 20 },
        { notes: "Waste: Beban Makan -kurang bahan", quantity: 5 },
        { notes: "Waste BOM Matcha Base", quantity: 3 },
        { notes: "Waste dibatalkan deadbeef", quantity: 2 },
        { notes: "Produksi 11223344", quantity: 8 },
        { notes: "SO Adjustment: kurang", quantity: 1 },
        { notes: "SO Realization: Nasi 3 porsi", quantity: 1 },
        { notes: "Mutasi TR-0001 dikirim", quantity: 7 },
        { notes: "Pengadaan PR-0001 dikirim", quantity: 9 },
        // Manual adjustments write the user's free-text reason as the note, so
        // only the ADJ-* reference identifies them.
        { notes: "stok rusak di gudang", reference: "ADJ-ABC123", quantity: 11 },
        { notes: "something-unrecognised", quantity: 4 },
        { notes: null, quantity: 6 },
      ];

      for (const m of movements) {
        await db.insert(schema.stockLedger).values({
          branchId,
          ingredientId,
          type: "OUT",
          quantity: m.quantity,
          balance: 0,
          reference: m.reference ?? uniq("REF"),
          notes: m.notes,
        });
      }

      const rows = await financeApi.getDailyIngredientUsageCore(admin, { branchId });
      const row = rows.find((r) => r.ingredientId === ingredientId);
      expect(row).toBeDefined();

      const asMap = new Map(row!.sources.map((s) => [s.source, s.quantity]));
      // A void's re-deduct is still a POS movement, not "other".
      expect(asMap.get("POS")).toBe(10 + 2);
      expect(asMap.get("Data Penjualan")).toBe(20);
      // All three waste tags are waste, whatever the mode or cancellation.
      expect(asMap.get("Waste")).toBe(5 + 3 + 2);
      expect(asMap.get("Produksi")).toBe(8);
      // Both SO tags are Stock Opname.
      expect(asMap.get("Stock Opname")).toBe(1 + 1);
      // Branch-to-branch transfers and procurement dispatch.
      expect(asMap.get("Mutasi")).toBe(7);
      expect(asMap.get("Pengadaan")).toBe(9);
      // Manual adjustment, recognised by its ADJ-* reference.
      expect(asMap.get("Penyesuaian")).toBe(11);
      // Unrecognised and NULL notes are reported honestly as Lainnya, not
      // silently folded into a real source.
      expect(asMap.get("Lainnya")).toBe(4 + 6);

      // The invariant that makes the breakdown trustworthy: the parts always
      // add up to the headline figure.
      const sum = row!.sources.reduce((acc, s) => acc + s.quantity, 0);
      expect(sum).toBe(row!.quantity);
      expect(row!.quantity).toBe(89);
    },
  );

  it.skipIf(!hasTestDatabaseUrl)(
    "ignores supplier-delivery correction rows instead of counting them as usage",
    async () => {
      const admin = await seedUser("super_admin");
      const branchId = await seedBranch();
      const ingredientId = await seedIngredient(branchId);

      await db.insert(schema.stockLedger).values([
        {
          branchId,
          ingredientId,
          type: "OUT",
          quantity: 7,
          balance: 0,
          reference: "REF-normal",
          notes: "POS Order abcd1234",
        },
        {
          branchId,
          ingredientId,
          type: "OUT",
          quantity: 312_500,
          balance: 0,
          reference: "REF-revert",
          notes: "Revert Supplier Delivery: Plastik Wiyung",
        },
        {
          branchId,
          ingredientId,
          type: "OUT",
          quantity: 50,
          balance: 0,
          reference: "REF-delete",
          notes: "Delete Supplier Delivery: PT Beras",
        },
        {
          branchId,
          ingredientId,
          type: "OUT",
          quantity: 25,
          balance: 0,
          reference: "REF-update",
          notes: "Supplier Delivery Update: PT A",
        },
      ]);

      const rows = await financeApi.getDailyIngredientUsageCore(admin, { branchId });
      const row = rows.find((r) => r.ingredientId === ingredientId);
      expect(row).toBeDefined();
      expect(row!.quantity).toBe(7);
      expect(row!.sources).toEqual([{ source: "POS", quantity: 7 }]);
    },
  );

  it.skipIf(!hasTestDatabaseUrl)(
    "a single-source ingredient reports one source, so the UI can stay quiet",
    async () => {
      const admin = await seedUser("super_admin");
      const branchId = await seedBranch();
      const ingredientId = await seedIngredient(branchId);

      await db.insert(schema.stockLedger).values({
        branchId,
        ingredientId,
        type: "OUT",
        quantity: 7,
        balance: 0,
        reference: uniq("REF"),
        notes: "POS Order only0000",
      });

      const rows = await financeApi.getDailyIngredientUsageCore(admin, { branchId });
      const row = rows.find((r) => r.ingredientId === ingredientId);
      expect(row?.sources).toEqual([{ source: "POS", quantity: 7 }]);
    },
  );

  it.skipIf(!hasTestDatabaseUrl)(
    "drops a voided order's OUT rows instead of counting stock that was returned",
    async () => {
      const admin = await seedUser("super_admin");
      const branchId = await seedBranch();
      const ingredientId = await seedIngredient(branchId);

      const [live] = await db
        .insert(schema.orders)
        .values({ branchId, channel: "Dine-in", subtotal: 50000, totalAmount: 50000 })
        .returning({ id: schema.orders.id });
      const [voided] = await db
        .insert(schema.orders)
        .values({
          branchId,
          channel: "Dine-in",
          subtotal: 20000,
          totalAmount: 20000,
          status: "Void",
          voidReason: "Salah Input",
        })
        .returning({ id: schema.orders.id });

      // The ledger keeps the original OUT rows after a void; the restore is a
      // separate IN row. This report reads only OUT, so without the status
      // filter the voided order's 4 units would still be counted.
      await db.insert(schema.stockLedger).values([
        {
          branchId,
          ingredientId,
          type: "OUT",
          quantity: 10,
          balance: 90,
          reference: live.id,
          notes: `POS Order ${live.id.slice(0, 8)}`,
        },
        {
          branchId,
          ingredientId,
          type: "OUT",
          quantity: 4,
          balance: 86,
          reference: voided.id,
          notes: `POS Order ${voided.id.slice(0, 8)}`,
        },
        {
          branchId,
          ingredientId,
          type: "IN",
          quantity: 4,
          balance: 90,
          reference: voided.id,
          notes: `Void Order ${voided.id.slice(0, 8)}: Salah Input`,
        },
      ]);

      const rows = await financeApi.getDailyIngredientUsageCore(admin, { branchId });
      const row = rows.find((r) => r.ingredientId === ingredientId);
      expect(row?.quantity).toBe(10);
      expect(row?.sources).toEqual([{ source: "POS", quantity: 10 }]);
    },
  );

  it.skipIf(!hasTestDatabaseUrl)(
    "drops a cancelled waste entry's OUT rows instead of counting returned stock",
    async () => {
      const admin = await seedUser("super_admin");
      const branchId = await seedBranch();
      const ingredientId = await seedIngredient(branchId);

      const [cancelled] = await db
        .insert(schema.wasteEntries)
        .values({
          branchId,
          ingredientId,
          quantity: 5,
          category: "Spoiled",
          submittedBy: admin.id,
          status: "Cancelled",
          cancelledAt: new Date(),
          cancelReason: "Salah Input",
        })
        .returning({ id: schema.wasteEntries.id });
      const [active] = await db
        .insert(schema.wasteEntries)
        .values({ branchId, ingredientId, quantity: 3, category: "Spoiled", submittedBy: admin.id })
        .returning({ id: schema.wasteEntries.id });

      // Same pattern as a void: the original OUT stays, the cancel writes IN on
      // the same waste-entry reference.
      await db.insert(schema.stockLedger).values([
        {
          branchId,
          ingredientId,
          type: "OUT",
          quantity: 5,
          balance: 95,
          reference: cancelled.id,
          notes: `Waste: Beban Makan -Salah Input`,
        },
        {
          branchId,
          ingredientId,
          type: "IN",
          quantity: 5,
          balance: 100,
          reference: cancelled.id,
          notes: `Waste dibatalkan ${cancelled.id.slice(0, 8)}`,
        },
        {
          branchId,
          ingredientId,
          type: "OUT",
          quantity: 3,
          balance: 97,
          reference: active.id,
          notes: `Waste: Beban Makan -rusak`,
        },
      ]);

      const rows = await financeApi.getDailyIngredientUsageCore(admin, { branchId });
      const row = rows.find((r) => r.ingredientId === ingredientId);
      expect(row?.quantity).toBe(3);
      expect(row?.sources).toEqual([{ source: "Waste", quantity: 3 }]);
    },
  );

  it.skipIf(!hasTestDatabaseUrl)(
    "drops a cancelled production's OUT rows under its YIELD- reference",
    async () => {
      const admin = await seedUser("super_admin");
      const branchId = await seedBranch();
      const ingredientId = await seedIngredient(branchId);

      const [cancelled] = await db
        .insert(schema.yieldConversions)
        .values({
          branchId,
          processedBy: admin.id,
          status: "Cancelled",
          cancelledAt: new Date(),
          cancelReason: "Salah Input",
        })
        .returning({ id: schema.yieldConversions.id });
      const [active] = await db
        .insert(schema.yieldConversions)
        .values({ branchId, processedBy: admin.id })
        .returning({ id: schema.yieldConversions.id });

      await db.insert(schema.stockLedger).values([
        {
          branchId,
          ingredientId,
          type: "OUT",
          quantity: 8,
          balance: 92,
          reference: `YIELD-${cancelled.id}`,
          notes: `Produksi ${cancelled.id.slice(0, 8)}`,
        },
        {
          branchId,
          ingredientId,
          type: "IN",
          quantity: 8,
          balance: 100,
          reference: `YIELD-${cancelled.id}`,
          notes: `Produksi dibatalkan ${cancelled.id.slice(0, 8)}`,
        },
        {
          branchId,
          ingredientId,
          type: "OUT",
          quantity: 2,
          balance: 98,
          reference: `YIELD-${active.id}`,
          notes: `Produksi ${active.id.slice(0, 8)}`,
        },
      ]);

      const rows = await financeApi.getDailyIngredientUsageCore(admin, { branchId });
      const row = rows.find((r) => r.ingredientId === ingredientId);
      expect(row?.quantity).toBe(2);
      expect(row?.sources).toEqual([{ source: "Produksi", quantity: 2 }]);
    },
  );
});

describe("Finance — channel P&L Omzet Real comes from Input Revenue", () => {
  // Noon UTC lands on the same Jakarta calendar day, so the tanggal bucket
  // is deterministic regardless of server timezone.
  const day = new Date(Date.UTC(2026, 9, 13, 12, 0, 0));

  async function seedOrder(
    branchId: string,
    channel: "ShopeeFood" | "Gofood",
    totalAmount: number,
    totalCogs: number,
    netSales: number,
  ) {
    await db.insert(schema.orders).values({
      branchId,
      channel,
      subtotal: totalAmount,
      totalAmount,
      totalCogs,
      netSales,
      createdAt: day,
    });
  }

  it.skipIf(!hasTestDatabaseUrl)(
    "rows without revenue input report null Omzet Real and null margin",
    async () => {
      const admin = await seedUser("super_admin");
      const branchId = await seedBranch();
      await seedOrder(branchId, "ShopeeFood", 1526500, 442212, 1221200);
      await seedOrder(branchId, "Gofood", 479400, 133290, 383520);

      const rows = await financeApi.getChannelPnlCore(admin, {
        branchId,
        dateFrom: "2026-10-13",
        dateTo: "2026-10-13",
      });
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r.tanggal).toBe("2026-10-13");
        expect(r.omzetReal).toBeNull();
        expect(r.margin).toBeNull();
      }
      // POS facts are still reported.
      const shopee = rows.find((r) => r.channel === "ShopeeFood");
      expect(shopee?.grossSales).toBe(1526500);
      expect(shopee?.hpp).toBe(442212);
      expect(shopee?.netSales).toBe(1221200);
    },
  );

  it.skipIf(!hasTestDatabaseUrl)(
    "an input sets Omzet Real and margin for its cell only",
    async () => {
      const admin = await seedUser("super_admin");
      const branchId = await seedBranch();
      await seedOrder(branchId, "ShopeeFood", 1526500, 442212, 1221200);
      await seedOrder(branchId, "Gofood", 479400, 133290, 383520);

      await financeApi.createChannelRevenueCore(admin, {
        branchId,
        date: "2026-10-13",
        channel: "ShopeeFood",
        amount: 569226,
      });

      const rows = await financeApi.getChannelPnlCore(admin, {
        branchId,
        dateFrom: "2026-10-13",
        dateTo: "2026-10-13",
      });
      const shopee = rows.find((r) => r.channel === "ShopeeFood");
      expect(shopee?.omzetReal).toBe(569226);
      expect(shopee?.margin).toBeCloseTo((569226 - 442212) / 569226, 10);
      const gojek = rows.find((r) => r.channel === "Gofood");
      expect(gojek?.omzetReal).toBeNull();
      expect(gojek?.margin).toBeNull();
    },
  );

  it.skipIf(!hasTestDatabaseUrl)("inputs from another branch do not leak in", async () => {
    const admin = await seedUser("super_admin");
    const branchId = await seedBranch();
    const otherBranchId = await seedBranch();
    await seedOrder(branchId, "ShopeeFood", 1526500, 442212, 1221200);

    await financeApi.createChannelRevenueCore(admin, {
      branchId: otherBranchId,
      date: "2026-10-13",
      channel: "ShopeeFood",
      amount: 999,
    });

    const rows = await financeApi.getChannelPnlCore(admin, {
      branchId,
      dateFrom: "2026-10-13",
      dateTo: "2026-10-13",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].omzetReal).toBeNull();
    expect(rows[0].margin).toBeNull();
  });

  it.skipIf(!hasTestDatabaseUrl)("upsert creates then updates the same cell", async () => {
    const admin = await seedUser("super_admin");
    const branchId = await seedBranch();
    await seedOrder(branchId, "ShopeeFood", 1526500, 442212, 1221200);

    const created = await financeApi.upsertChannelRevenueCore(admin, {
      branchId,
      date: "2026-10-13",
      channel: "ShopeeFood",
      amount: 569226,
    });
    expect(created.amount).toBe(569226);

    const updated = await financeApi.upsertChannelRevenueCore(admin, {
      branchId,
      date: "2026-10-13",
      channel: "ShopeeFood",
      amount: 600000,
      notes: "revisi payout",
    });
    expect(updated.id).toBe(created.id);
    expect(updated.amount).toBe(600000);

    const stored = await db
      .select()
      .from(schema.channelRevenues)
      .where(
        and(
          eq(schema.channelRevenues.branchId, branchId),
          eq(schema.channelRevenues.date, "2026-10-13"),
          eq(schema.channelRevenues.channel, "ShopeeFood"),
        ),
      );
    expect(stored).toHaveLength(1);

    const rows = await financeApi.getChannelPnlCore(admin, {
      branchId,
      dateFrom: "2026-10-13",
      dateTo: "2026-10-13",
    });
    expect(rows[0].omzetReal).toBe(600000);
    expect(rows[0].margin).toBeCloseTo((600000 - 442212) / 600000, 10);
  });

  it.skipIf(!hasTestDatabaseUrl)("upsert rejects wrong roles and negative amounts", async () => {
    const branchAdmin = await seedUser("branch_admin");
    const admin = await seedUser("super_admin");
    const branchId = await seedBranch();

    await expect(
      financeApi.upsertChannelRevenueCore(branchAdmin, {
        branchId,
        date: "2026-10-13",
        channel: "ShopeeFood",
        amount: 1000,
      }),
    ).rejects.toThrow("Forbidden: insufficient role");

    await expect(
      financeApi.upsertChannelRevenueCore(admin, {
        branchId,
        date: "2026-10-13",
        channel: "ShopeeFood",
        amount: -5,
      }),
    ).rejects.toThrow("non-negatif");
  });
});

describe("Finance — payout-based daily P&L (ADR 0028)", () => {
  const day = new Date(Date.UTC(2026, 9, 14, 12, 0, 0));
  const tanggal = "2026-10-14";

  async function seedOrder(
    branchId: string,
    channel: "ShopeeFood" | "Gofood",
    totalAmount: number,
    totalCogs: number,
    netSales: number,
  ) {
    await db.insert(schema.orders).values({
      branchId,
      channel,
      subtotal: totalAmount,
      totalAmount,
      totalCogs,
      netSales,
      createdAt: day,
    });
  }

  it.skipIf(!hasTestDatabaseUrl)(
    "uses the payout where input, falls back to POS net, and adds the adjustment",
    async () => {
      const admin = await seedUser("super_admin");
      const branchId = await seedBranch();
      await seedOrder(branchId, "ShopeeFood", 1_000_000, 400_000, 864_160);
      await seedOrder(branchId, "Gofood", 300_000, 200_000, 280_320);
      await db.insert(schema.channelRevenues).values({
        branchId,
        date: tanggal,
        channel: "ShopeeFood",
        amount: 512_509,
        submittedBy: admin.id,
      });
      await db.insert(schema.dailyOverrides).values({
        branchId,
        date: tanggal,
        field: "omzet_adjustment",
        value: -1_000,
      });

      const rows = await financeApi.getDailyPnlCore(admin, {
        branchId,
        dateFrom: tanggal,
        dateTo: tanggal,
      });

      expect(rows).toHaveLength(1);
      const [row] = rows;
      expect(row.date).toBe(tanggal);
      expect(row.channels.map((c) => c.channel)).toEqual(["Gofood", "ShopeeFood"]);

      const gojek = row.channels[0];
      expect(gojek.source).toBe("pos");
      expect(gojek.payout).toBeNull();
      expect(gojek.omzet).toBe(280_320);

      const shopee = row.channels[1];
      expect(shopee.source).toBe("payout");
      expect(shopee.omzet).toBe(512_509);
      expect(shopee.gap).toBe(512_509 - 864_160);
      expect(shopee.margin).toBeCloseTo((512_509 - 400_000) / 512_509, 10);

      expect(row.hpp).toBe(600_000);
      expect(row.adjustment).toBe(-1_000);
      expect(row.omzet).toBe(512_509 + 280_320 - 1_000);
      expect(row.grossProfit).toBe(row.omzet - 600_000);
    },
  );

  it.skipIf(!hasTestDatabaseUrl)(
    "excludes the channel-less adjustment when a channel is filtered",
    async () => {
      const admin = await seedUser("super_admin");
      const branchId = await seedBranch();
      await seedOrder(branchId, "ShopeeFood", 1_000_000, 400_000, 864_160);
      await seedOrder(branchId, "Gofood", 300_000, 200_000, 280_320);
      await db.insert(schema.dailyOverrides).values({
        branchId,
        date: tanggal,
        field: "omzet_adjustment",
        value: -1_000,
      });

      const rows = await financeApi.getDailyPnlCore(admin, {
        branchId,
        dateFrom: tanggal,
        dateTo: tanggal,
        channel: "Gofood",
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].channels.map((c) => c.channel)).toEqual(["Gofood"]);
      expect(rows[0].adjustment).toBe(0);
      expect(rows[0].omzet).toBe(280_320);
    },
  );

  it.skipIf(!hasTestDatabaseUrl)(
    "a zero adjustment deletes the row instead of storing a no-op",
    async () => {
      const admin = await seedUser("super_admin");
      const branchId = await seedBranch();
      await db.insert(schema.dailyOverrides).values({
        branchId,
        date: tanggal,
        field: "omzet_adjustment",
        value: -1_000,
      });

      await financeApi.upsertDailyOverrideCore(admin, {
        branchId,
        date: tanggal,
        field: "omzet_adjustment",
        value: 0,
      });

      const stored = await db
        .select()
        .from(schema.dailyOverrides)
        .where(
          and(
            eq(schema.dailyOverrides.branchId, branchId),
            eq(schema.dailyOverrides.date, tanggal),
            eq(schema.dailyOverrides.field, "omzet_adjustment"),
          ),
        );
      expect(stored).toHaveLength(0);

      const rows = await financeApi.getDailyPnlCore(admin, {
        branchId,
        dateFrom: tanggal,
        dateTo: tanggal,
      });
      expect(rows).toEqual([]);
    },
  );
});

describe("Finance — Pencatatan Manual summary", () => {
  it.skipIf(!hasTestDatabaseUrl)(
    "counts active staff meals and all operational expense categories",
    async () => {
      const branchId = await seedBranch();
      const admin = await seedUser("super_admin");
      const ingredientId = await seedIngredient(branchId);
      const createdAt = new Date("2026-08-28T03:00:00.000Z");

      await db.insert(schema.wasteEntries).values([
        {
          branchId,
          ingredientId,
          quantity: 5,
          category: "Beban Makan",
          valuation: 5000,
          submittedBy: admin.id,
          status: "Active",
          createdAt,
        },
        {
          branchId,
          ingredientId,
          quantity: 9,
          category: "Beban Makan",
          valuation: 9000,
          submittedBy: admin.id,
          status: "Cancelled",
          createdAt,
          cancelledAt: createdAt,
          cancelledBy: admin.id,
          cancelReason: "test",
        },
      ]);

      await db.insert(schema.operationalExpenses).values([
        {
          branchId,
          category: "Biaya Operasional",
          amount: 20000,
          date: "2026-08-28",
          submittedBy: admin.id,
        },
        {
          branchId,
          category: "Operasional",
          amount: 3000,
          date: "2026-08-28",
          submittedBy: admin.id,
        },
        {
          branchId,
          category: "Perbaikan",
          amount: 7000,
          date: "2026-08-28",
          submittedBy: admin.id,
        },
        {
          branchId,
          category: "Gaji",
          amount: 50000,
          date: "2026-08-28",
          submittedBy: admin.id,
        },
        {
          branchId,
          category: "Sewa",
          amount: 40000,
          date: "2026-08-28",
          submittedBy: admin.id,
        },
      ]);

      const summary = await financeApi.getPencatatanManualSummaryCore(admin, {
        branchId,
        dateFrom: "2026-08-28",
        dateTo: "2026-08-29",
      });

      // Cancelled staff meal is reversed, so only the active Rp5.000 counts.
      expect(summary.biayaMakanStaff).toBe(5000);
      // Waste's "Biaya Operasional" + manual "Operasional" + legacy "Perbaikan".
      expect(summary.biayaOperasional).toBe(30000);
      expect(summary.biayaGaji).toBe(50000);
      expect(summary.biayaSewa).toBe(40000);
      expect(summary.total).toBe(125000);
    },
  );
});
