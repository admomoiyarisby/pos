import * as XLSX from "xlsx";
import type { WasteReport, WasteReportUrlFilters } from "./waste-report";
import {
  formatWaktu,
  getWasteReport,
  groupWasteRows,
  parseWasteReportFilters,
} from "./waste-report";

/**
 * Excel twin of the printable waste report: one sheet with the per-item recap
 * and one with the per-entry detail, so a reviewer can filter and sort in
 * Excel instead of squinting at a printed table.
 */
export function buildWasteReportWorkbook(report: WasteReport): XLSX.WorkBook {
  const workbook = XLSX.utils.book_new();
  const groups = groupWasteRows(report.rows);
  const activeRows = report.rows.filter((row) => row.status === "Active");
  const totalLoss = activeRows.reduce((sum, row) => sum + row.valuation, 0);

  const recapHeader = ["No", "Item", "Kode", "Tipe", "Satuan", "Entri Aktif", "Qty (Aktif)"];
  if (report.showValuation) recapHeader.push("Nilai Kerugian");
  recapHeader.push("Dibatalkan");

  const recapRows: (string | number)[][] = groups.map((group, index) => {
    const row: (string | number)[] = [
      index + 1,
      group.name,
      group.code ?? "",
      group.type,
      group.unit,
      group.activeCount,
      group.activeQty,
    ];
    if (report.showValuation) row.push(group.loss);
    row.push(group.cancelledCount);
    return row;
  });
  const recapTotal: (string | number)[] = [
    "Total",
    `${groups.length} item`,
    "",
    "",
    "",
    activeRows.length,
    "",
  ];
  if (report.showValuation) recapTotal.push(totalLoss);
  recapTotal.push(report.rows.length - activeRows.length);

  const recap = XLSX.utils.aoa_to_sheet([recapHeader, ...recapRows, recapTotal]);
  recap["!cols"] = [
    { wch: 5 },
    { wch: 32 },
    { wch: 16 },
    { wch: 8 },
    { wch: 10 },
    { wch: 12 },
    { wch: 12 },
    ...(report.showValuation ? [{ wch: 16 }] : []),
    { wch: 12 },
  ];
  XLSX.utils.book_append_sheet(workbook, recap, "Rekap per Item");

  const detailHeader = [
    "No",
    "Waktu (WIB)",
    "Cabang",
    "Item",
    "Kode",
    "Tipe",
    "Satuan",
    "Kategori",
    "Qty",
  ];
  if (report.showValuation) detailHeader.push("Nilai Kerugian");
  detailHeader.push(
    "Status",
    "Periksa Duplikat",
    "Keterangan",
    "Investigasi",
    "Alasan Batal",
    "Dicatat Oleh",
  );

  let number = 0;
  const detailRows: (string | number)[][] = groups.flatMap((group) =>
    [...group.entries]
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((entry) => {
        number += 1;
        const row: (string | number)[] = [
          number,
          formatWaktu(entry.createdAt),
          entry.branchName,
          group.name,
          group.code ?? "",
          group.type,
          group.unit,
          entry.category,
          entry.quantity,
        ];
        if (report.showValuation) row.push(entry.valuation);
        row.push(
          entry.status === "Cancelled" ? "Dibatalkan" : "Aktif",
          entry.suspectDuplicate ? "YA" : "",
          entry.notes ?? "",
          entry.investigationNote ?? "",
          entry.cancelReason ?? "",
          entry.submittedByName,
        );
        return row;
      }),
  );

  const detail = XLSX.utils.aoa_to_sheet([detailHeader, ...detailRows]);
  detail["!cols"] = [
    { wch: 5 },
    { wch: 20 },
    { wch: 24 },
    { wch: 28 },
    { wch: 16 },
    { wch: 8 },
    { wch: 10 },
    { wch: 18 },
    { wch: 10 },
    ...(report.showValuation ? [{ wch: 16 }] : []),
    { wch: 12 },
    { wch: 16 },
    { wch: 40 },
    { wch: 40 },
    { wch: 40 },
    { wch: 24 },
  ];
  XLSX.utils.book_append_sheet(workbook, detail, "Rincian per Entri");

  return workbook;
}

/** XLSX bytes for the report, ready for an `attachment` response. */
export async function buildWasteReportXlsx(
  filters: WasteReportUrlFilters,
): Promise<Uint8Array<ArrayBuffer>> {
  const report = await getWasteReport(parseWasteReportFilters(filters));
  const buffer = XLSX.write(buildWasteReportWorkbook(report), {
    bookType: "xlsx",
    type: "buffer",
    compression: true,
  });
  return Uint8Array.from(buffer);
}

/** A filename that says which slice was exported, without path characters. */
export function wasteReportFilename(filters: WasteReportUrlFilters): string {
  const from = filters.dateFrom ?? "semua";
  const to = filters.dateTo ?? "semua";
  return `laporan-waste-${from}-${to}.xlsx`;
}
