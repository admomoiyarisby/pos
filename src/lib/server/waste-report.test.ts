import * as XLSX from "xlsx";
import { describe, expect, it } from "vite-plus/test";
import { buildWasteReportWorkbook } from "./waste-report-xlsx";
import {
  flagDuplicateSuspects,
  groupWasteRows,
  parseWasteReportFilters,
  renderWasteReportHtml,
  type WasteReport,
  type WasteReportRow,
} from "./waste-report";

function row(overrides: Partial<WasteReportRow> = {}): WasteReportRow {
  return {
    id: "11111111-1111-1111-1111-111111111111",
    createdAt: new Date("2026-11-10T04:00:00.000Z"),
    branchName: "Sidoarjo",
    itemKey: "bahan:abc",
    itemName: "Es Teh",
    itemCode: "ING-001",
    itemType: "Bahan",
    unit: "ml",
    quantity: 250,
    category: "Spoiled",
    staffName: null,
    notes: null,
    investigationNote: null,
    valuation: 5000,
    status: "Active",
    cancelReason: null,
    submittedByName: "Budi",
    suspectDuplicate: false,
    ...overrides,
  };
}

function report(rows: WasteReportRow[], showValuation = true): WasteReport {
  return {
    rows,
    filters: parseWasteReportFilters({ dateFrom: "2026-11-01", dateTo: "2026-11-30" }),
    periodLabel: "2026-11-01 s.d. 2026-11-30",
    branchLabel: "Semua Cabang",
    categoryLabel: "Semua Kategori",
    statusLabel: "Aktif + Dibatalkan",
    showValuation,
    showBranchColumn: true,
  };
}

describe("buildWasteReportWorkbook", () => {
  it("puts the recap and the per-entry detail on separate sheets", () => {
    const workbook = buildWasteReportWorkbook(report([row()]));
    expect(workbook.SheetNames).toEqual(["Rekap per Item", "Rincian per Entri"]);

    const recap = workbook.Sheets["Rekap per Item"];
    expect(recap.B2.v).toBe("Es Teh");
    expect(recap.G2.v).toBe(250);

    const detail = workbook.Sheets["Rincian per Entri"];
    expect(detail.H2.v).toBe("Spoiled");
    expect(detail.I2.v).toBe(250);

    // The download is a real XLSX (a ZIP archive), not a renamed HTML error.
    const bytes = XLSX.write(workbook, {
      bookType: "xlsx",
      type: "buffer",
      compression: true,
    });
    expect(bytes.length).toBeGreaterThan(100);
    expect(bytes[0]).toBe(0x50); // "P" of the PK zip signature
  });
});

describe("parseWasteReportFilters", () => {
  it("drops garbage instead of letting a query string widen the report", () => {
    const parsed = parseWasteReportFilters({
      dateFrom: "not-a-date",
      branchId: "not-a-uuid",
      category: "Semua",
      status: "Everything",
      search: "x".repeat(300),
      noInvestigation: "true",
    });
    expect(parsed.dateFrom).toBeUndefined();
    expect(parsed.branchId).toBeUndefined();
    expect(parsed.category).toBeUndefined();
    expect(parsed.status).toBeUndefined();
    expect(parsed.search).toBeUndefined();
    expect(parsed.noInvestigation).toBe(true);
  });
});

describe("flagDuplicateSuspects", () => {
  it("flags only active rows with the same item, day, qty and category", () => {
    const duplicate = row({ id: "second", createdAt: new Date("2026-11-10T09:00:00.000Z") });
    const otherDay = row({ id: "third", createdAt: new Date("2026-11-11T04:00:00.000Z") });
    const otherQty = row({ id: "fourth", quantity: 300 });
    const cancelled = row({ id: "fifth", status: "Cancelled", valuation: 5000 });

    const flagged = flagDuplicateSuspects([row(), duplicate, otherDay, otherQty, cancelled]);
    expect(flagged.map((entry) => entry.suspectDuplicate)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});

describe("groupWasteRows", () => {
  it("recaps per item and leaves cancelled entries out of qty and loss", () => {
    const groups = groupWasteRows([
      row(),
      row({ id: "second", quantity: 100, valuation: 2000 }),
      row({ id: "third", status: "Cancelled", quantity: 999, valuation: 9999 }),
      row({
        id: "menu",
        itemKey: "menu:xyz",
        itemName: "Nasi Goreng",
        itemType: "Menu",
        unit: "porsi",
        quantity: 2,
        valuation: 40000,
      }),
    ]);

    expect(groups).toHaveLength(2);
    expect(groups[0].name).toBe("Nasi Goreng");
    expect(groups[0].activeQty).toBe(2);
    expect(groups[0].loss).toBe(40000);
    expect(groups[1].name).toBe("Es Teh");
    expect(groups[1].activeCount).toBe(2);
    expect(groups[1].cancelledCount).toBe(1);
    expect(groups[1].activeQty).toBe(350);
    expect(groups[1].loss).toBe(7000);
  });
});

describe("renderWasteReportHtml", () => {
  it("prints a per-item recap followed by per-item detail with duplicate hints", () => {
    const html = renderWasteReportHtml(
      report([
        row({ suspectDuplicate: true, notes: "Tumpah <script>alert(1)</script>" }),
        row({ id: "second", createdAt: new Date("2026-11-10T05:00:00.000Z") }),
        row({ id: "menu", itemKey: "menu:xyz", itemName: "Nasi Goreng", unit: "porsi" }),
      ]),
    );

    expect(html).toContain("Laporan Waste — Rekap per Item");
    expect(html.indexOf("Rekap per Item")).toBeLessThan(html.indexOf("Rincian per Item"));
    expect(html).toContain("Es Teh");
    expect(html).toContain("Nasi Goreng");
    expect(html).toContain("PERIKSA DUPLIKAT?");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("window.print()");
    expect(html).toContain("@page { size: A4 landscape;");
  });

  it("omits the valuation columns for a branch admin", () => {
    const html = renderWasteReportHtml(report([row()], false));
    expect(html).not.toContain(">Nilai Kerugian</th>");
    expect(html).not.toContain('card-label">Total Kerugian');
    expect(html).toContain("Cabang");
  });
});
