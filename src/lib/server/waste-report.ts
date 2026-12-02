import { and, desc, eq, inArray, isNull, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";
import { branches, ingredients, recipes, users, wasteEntries } from "#/db/schema";
import { db } from "#/lib/server/db";
import { toDateInputValue } from "#/lib/utils";
import { requireAuth } from "./auth";
import { scopedBranchIds } from "./branch-scope";
import { fuzzySearch } from "./fuzzy";
import { buildPrintHtml, escapeHtml, formatRupiah } from "./html-utils";

const WASTE_CATEGORIES = ["Beban Makan", "Biaya Operasional", "Spoiled", "Denda"] as const;

/**
 * The filters the two waste outputs accept. They mirror the URL state of
 * `/waste`, so what the user sees on screen is what appears in the report.
 */
export interface WasteReportUrlFilters {
  dateFrom?: string;
  dateTo?: string;
  branchId?: string;
  category?: string;
  status?: string;
  search?: string;
  noInvestigation?: string;
}

export interface WasteReportFilters {
  dateFrom?: string;
  dateTo?: string;
  branchId?: string;
  category?: (typeof WASTE_CATEGORIES)[number];
  status?: "Active" | "Cancelled";
  search?: string;
  noInvestigation: boolean;
}

/** Query-string values are untrusted: drop anything that is not a real filter. */
export function parseWasteReportFilters(filters: WasteReportUrlFilters): WasteReportFilters {
  const parsed = z
    .object({
      dateFrom: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .catch(undefined),
      dateTo: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .catch(undefined),
      branchId: z.string().uuid().optional().catch(undefined),
      category: z.enum(WASTE_CATEGORIES).optional().catch(undefined),
      status: z.enum(["Active", "Cancelled"]).optional().catch(undefined),
      search: z.string().max(200).optional().catch(undefined),
      noInvestigation: z.string().max(10).optional().catch(undefined),
    })
    .parse(filters);
  return { ...parsed, noInvestigation: parsed.noInvestigation === "true" };
}

export interface WasteReportRow {
  id: string;
  createdAt: Date;
  branchName: string;
  itemKey: string;
  itemName: string;
  itemCode: string | null;
  itemType: "Bahan" | "Menu";
  unit: string;
  quantity: number;
  category: string;
  staffName: string | null;
  notes: string | null;
  investigationNote: string | null;
  valuation: number;
  status: "Active" | "Cancelled";
  cancelReason: string | null;
  submittedByName: string;
  /** Same item + Jakarta day + qty + category as another active entry. */
  suspectDuplicate: boolean;
}

export interface WasteReport {
  rows: WasteReportRow[];
  filters: WasteReportFilters;
  periodLabel: string;
  branchLabel: string;
  categoryLabel: string;
  statusLabel: string;
  showValuation: boolean;
  showBranchColumn: boolean;
}

export interface WasteItemGroup {
  key: string;
  name: string;
  code: string | null;
  type: "Bahan" | "Menu";
  unit: string;
  entries: WasteReportRow[];
  activeCount: number;
  cancelledCount: number;
  activeQty: number;
  loss: number;
}

/**
 * Flag same-day, same-item, same-quantity, same-category entries. This is a
 * prompt to look twice, never a verdict: two real spills can legitimately be
 * identical. The check is deliberately simple enough for a human to reproduce
 * from the printed columns.
 */
export function flagDuplicateSuspects(rows: WasteReportRow[]): WasteReportRow[] {
  const counts = new Map<string, number>();
  const keyOf = (row: WasteReportRow): string =>
    [row.itemKey, toDateInputValue(row.createdAt), row.quantity, row.category].join("|");

  for (const row of rows) {
    if (row.status !== "Active") continue;
    const key = keyOf(row);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return rows.map((row) =>
    row.status === "Active" ? { ...row, suspectDuplicate: (counts.get(keyOf(row)) ?? 0) > 1 } : row,
  );
}

/**
 * Group the detail rows into the per-item recap. Cancelled entries keep a
 * separate count but contribute neither quantity nor loss.
 */
export function groupWasteRows(rows: WasteReportRow[]): WasteItemGroup[] {
  const groups = new Map<string, WasteItemGroup>();
  for (const row of rows) {
    let group = groups.get(row.itemKey);
    if (!group) {
      group = {
        key: row.itemKey,
        name: row.itemName,
        code: row.itemCode,
        type: row.itemType,
        unit: row.unit,
        entries: [],
        activeCount: 0,
        cancelledCount: 0,
        activeQty: 0,
        loss: 0,
      };
      groups.set(row.itemKey, group);
    }
    group.entries.push(row);
    if (row.status === "Active") {
      group.activeCount += 1;
      group.activeQty += row.quantity;
      group.loss += row.valuation;
    } else {
      group.cancelledCount += 1;
    }
  }
  return [...groups.values()].sort(
    (a, b) => b.loss - a.loss || a.name.localeCompare(b.name, "id-ID"),
  );
}

function jakartaDayClauses(column: SQLWrapper, from?: string, to?: string): SQL[] {
  const clauses: SQL[] = [];
  if (from) {
    clauses.push(sql`DATE((${column} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${from}`);
  }
  if (to) {
    clauses.push(sql`DATE((${column} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${to}`);
  }
  return clauses;
}

/**
 * Load the exact slice the user is looking at. The branch predicate comes from
 * the caller's scope, never from the query string: a hand-edited `branchId`
 * must not widen an area manager's report or leak another branch's waste.
 */
export async function getWasteReport(filters: WasteReportFilters): Promise<WasteReport> {
  const user = await requireAuth();
  const branchIds = await scopedBranchIds(user, filters.branchId);
  const branchCondition = !branchIds
    ? undefined
    : branchIds.length === 0
      ? sql`false`
      : branchIds.length === 1
        ? eq(wasteEntries.branchId, branchIds[0])
        : inArray(wasteEntries.branchId, branchIds);

  let branchLabel = "Semua Cabang";
  if (branchIds?.length === 1) {
    const [branch] = await db
      .select({ name: branches.name })
      .from(branches)
      .where(eq(branches.id, branchIds[0]))
      .limit(1);
    branchLabel = branch?.name ?? "-";
  }

  const result = await db
    .select({
      id: wasteEntries.id,
      createdAt: wasteEntries.createdAt,
      branchName: branches.name,
      ingredientId: wasteEntries.ingredientId,
      ingredientName: ingredients.name,
      ingredientCode: ingredients.code,
      stockUnit: ingredients.stockUnit,
      recipeId: wasteEntries.recipeId,
      recipeName: recipes.name,
      recipeCode: recipes.code,
      quantity: wasteEntries.quantity,
      category: wasteEntries.category,
      staffName: wasteEntries.staffName,
      notes: wasteEntries.notes,
      investigationNote: wasteEntries.investigationNote,
      valuation: wasteEntries.valuation,
      status: wasteEntries.status,
      cancelReason: wasteEntries.cancelReason,
      submittedByName: users.name,
    })
    .from(wasteEntries)
    .leftJoin(ingredients, eq(wasteEntries.ingredientId, ingredients.id))
    .leftJoin(recipes, eq(wasteEntries.recipeId, recipes.id))
    .leftJoin(branches, eq(wasteEntries.branchId, branches.id))
    .leftJoin(users, eq(wasteEntries.submittedBy, users.id))
    .where(
      and(
        isNull(wasteEntries.deletedAt),
        branchCondition,
        ...jakartaDayClauses(wasteEntries.createdAt, filters.dateFrom, filters.dateTo),
        filters.category ? eq(wasteEntries.category, filters.category) : undefined,
        filters.status ? eq(wasteEntries.status, filters.status) : undefined,
        filters.search
          ? or(
              fuzzySearch(ingredients.name, filters.search),
              fuzzySearch(recipes.name, filters.search),
            )
          : undefined,
        filters.noInvestigation
          ? or(
              isNull(wasteEntries.investigationNote),
              sql`btrim(${wasteEntries.investigationNote}) = ''`,
            )
          : undefined,
      ),
    )
    .orderBy(desc(wasteEntries.createdAt));

  // Branch admins cannot see HPP-derived values anywhere else either (see
  // getWasteEntries); the report hides the column entirely for them.
  const showValuation = user.role !== "branch_admin";
  const rows: WasteReportRow[] = result.map((row) => ({
    id: row.id,
    createdAt: row.createdAt,
    branchName: row.branchName ?? "-",
    itemKey: row.ingredientId ? `bahan:${row.ingredientId}` : `menu:${row.recipeId ?? row.id}`,
    itemName: row.ingredientName ?? row.recipeName ?? "Item tidak dikenal",
    itemCode: row.ingredientCode ?? row.recipeCode,
    itemType: row.ingredientId ? "Bahan" : "Menu",
    unit: row.ingredientId ? (row.stockUnit ?? "-") : "porsi",
    quantity: row.quantity,
    category: row.category,
    staffName: row.staffName,
    notes: row.notes,
    investigationNote: row.investigationNote,
    valuation: showValuation ? row.valuation : 0,
    status: row.status,
    cancelReason: row.cancelReason,
    submittedByName: row.submittedByName ?? "-",
    suspectDuplicate: false,
  }));

  return {
    rows: flagDuplicateSuspects(rows),
    filters,
    periodLabel:
      filters.dateFrom || filters.dateTo
        ? `${filters.dateFrom ?? "-"} s.d. ${filters.dateTo ?? "-"}`
        : "Semua Periode",
    branchLabel,
    categoryLabel: filters.category ?? "Semua Kategori",
    statusLabel: filters.status ?? "Aktif + Dibatalkan",
    showValuation,
    showBranchColumn: branchIds?.length !== 1,
  };
}

function formatQuantity(value: number): string {
  return new Intl.NumberFormat("id-ID", { maximumFractionDigits: 3 }).format(value);
}

export function formatWaktu(value: Date): string {
  const time = new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Jakarta",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(value);
  return `${toDateInputValue(value)} ${time} WIB`;
}

function formatNote(row: WasteReportRow): string {
  const parts: string[] = [];
  if (row.suspectDuplicate) {
    parts.push('<span style="color:#b45309;font-weight:bold;">[PERIKSA DUPLIKAT?]</span>');
  }
  if (row.category === "Denda" && row.staffName) parts.push(`Staf: ${escapeHtml(row.staffName)}`);
  if (row.notes?.trim()) parts.push(escapeHtml(row.notes.trim()).replace(/\n/g, "<br>"));
  if (row.investigationNote?.trim()) {
    parts.push(`Investigasi: ${escapeHtml(row.investigationNote.trim()).replace(/\n/g, "<br>")}`);
  }
  if (row.status === "Cancelled" && row.cancelReason?.trim()) {
    parts.push(`Alasan batal: ${escapeHtml(row.cancelReason.trim())}`);
  }
  return parts.length > 0 ? parts.join("<br>") : "—";
}

/**
 * Pure renderer: given a report's rows, produce the A4 landscape document.
 * Kept separate from `getWasteReport` so the grouping and the duplicate hints
 * can be tested without a database or a session.
 */
export function renderWasteReportHtml(report: WasteReport): string {
  const groups = groupWasteRows(report.rows);
  const activeRows = report.rows.filter((row) => row.status === "Active");
  const totalLoss = activeRows.reduce((sum, row) => sum + row.valuation, 0);
  const cancelledCount = report.rows.length - activeRows.length;
  const suspectCount = report.rows.filter((row) => row.suspectDuplicate).length;

  const cards = [
    `<div class="card"><div class="card-label">Total Entri</div><div class="card-value">${report.rows.length}</div></div>`,
    `<div class="card"><div class="card-label">Item Terlibat</div><div class="card-value">${groups.length}</div></div>`,
    ...(report.showValuation
      ? [
          `<div class="card"><div class="card-label">Total Kerugian</div><div class="card-value red">${formatRupiah(totalLoss)}</div></div>`,
        ]
      : []),
    `<div class="card"><div class="card-label">Dibatalkan</div><div class="card-value">${cancelledCount}</div></div>`,
    `<div class="card"><div class="card-label">Perlu Dicek</div><div class="card-value">${suspectCount}</div></div>`,
  ].join("\n");

  const valuationHeader = report.showValuation
    ? '<th style="width:95pt;text-align:right;">Nilai Kerugian</th>'
    : "";
  const recapRows =
    groups.length === 0
      ? '<tr><td colspan="8" style="text-align:center;color:#666;">Tidak ada entri waste untuk filter ini.</td></tr>'
      : groups
          .map(
            (group, index) => `<tr>
    <td>${index + 1}</td>
    <td>${escapeHtml(group.name)}${group.code ? `<br><span style="color:#777;">${escapeHtml(group.code)}</span>` : ""}</td>
    <td>${group.type}</td>
    <td>${escapeHtml(group.unit)}</td>
    <td style="text-align:right;">${group.activeCount}</td>
    <td style="text-align:right;">${formatQuantity(group.activeQty)}</td>
    ${report.showValuation ? `<td style="text-align:right;">${formatRupiah(group.loss)}</td>` : ""}
    <td style="text-align:right;">${group.cancelledCount}</td>
  </tr>`,
          )
          .join("\n");

  const detailHeader = `<th style="width:100pt;">Waktu</th>${
    report.showBranchColumn ? "<th>Cabang</th>" : ""
  }<th>Kategori</th><th style="width:55pt;text-align:right;">Qty</th>${valuationHeader}<th>Keterangan</th><th style="width:55pt;">Status</th><th>Dicatat Oleh</th>`;

  const detail =
    groups.length === 0
      ? '<p style="padding:12pt;color:#666;">Tidak ada rincian untuk filter ini.</p>'
      : groups
          .map((group, index) => {
            const rows = [...group.entries].sort(
              (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
            );
            const detailRows = rows
              .map(
                (row) => `<tr>
    <td style="white-space:nowrap;">${formatWaktu(row.createdAt)}</td>
    ${report.showBranchColumn ? `<td>${escapeHtml(row.branchName)}</td>` : ""}
    <td>${escapeHtml(row.category)}${row.category === "Denda" && row.staffName ? `<br><span style="color:#777;">${escapeHtml(row.staffName)}</span>` : ""}</td>
    <td style="text-align:right;">${formatQuantity(row.quantity)}</td>
    ${report.showValuation ? `<td style="text-align:right;">${formatRupiah(row.valuation)}</td>` : ""}
    <td>${formatNote(row)}</td>
    <td>${row.status === "Cancelled" ? "Dibatalkan" : "Aktif"}</td>
    <td>${escapeHtml(row.submittedByName)}</td>
  </tr>`,
              )
              .join("\n");
            return `<div class="section-title">${index + 1}. ${escapeHtml(group.name)}${group.code ? ` (${escapeHtml(group.code)})` : ""} — ${group.type} • Satuan: ${escapeHtml(group.unit)} • ${group.entries.length} entri</div>
<table>
<thead><tr>${detailHeader}</tr></thead>
<tbody>
${detailRows}
</tbody>
</table>`;
          })
          .join("\n");

  const body = `<div class="header">
  <div class="title">Laporan Waste — Rekap per Item</div>
  <div class="subtitle">Omoiyari POS</div>
  <div style="margin-top:8pt;font-size:10pt;">
    <div><strong>Periode:</strong> ${escapeHtml(report.periodLabel)}</div>
    <div><strong>Cabang:</strong> ${escapeHtml(report.branchLabel)}</div>
    <div><strong>Kategori:</strong> ${escapeHtml(report.categoryLabel)} &nbsp; <strong>Status:</strong> ${escapeHtml(report.statusLabel)}</div>
    ${report.filters.search ? `<div><strong>Pencarian:</strong> ${escapeHtml(report.filters.search)}</div>` : ""}
  </div>
</div>

<div class="cards">
${cards}
</div>

<div class="section-title">Rekap per Item</div>
<table>
<thead><tr>
  <th style="width:28pt;">No</th><th>Item</th><th style="width:45pt;">Tipe</th><th style="width:55pt;">Satuan</th>
  <th style="width:55pt;text-align:right;">Entri</th><th style="width:65pt;text-align:right;">Qty</th>
  ${valuationHeader}<th style="width:60pt;text-align:right;">Dibatalkan</th>
</tr></thead>
<tbody>
${recapRows}
</tbody>
</table>

<div class="section-title">Rincian per Item</div>
${detail}

<p style="font-size:8pt;color:#666;margin-top:12pt;line-height:1.5;">
  Rekap hanya menghitung entri Aktif. Entri Dibatalkan tetap dirinci, tidak masuk Qty maupun Nilai Kerugian.
  Total Qty tidak dijumlahkan lintas item karena satuan tiap item berbeda.
  Tanda <strong>[PERIKSA DUPLIKAT?]</strong> menandai entri dengan item, tanggal, qty, dan kategori yang sama — mohon dicek manual.
</p>`;

  return buildPrintHtml("Laporan Waste — Rekap per Item", body, "landscape");
}

/** Printable A4 document (the browser's Save as PDF), served by the GET route. */
export async function buildWastePrintHtml(filters: WasteReportUrlFilters): Promise<string> {
  return renderWasteReportHtml(await getWasteReport(parseWasteReportFilters(filters)));
}
