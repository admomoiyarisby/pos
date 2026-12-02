/**
 * Links to printable documents.
 *
 * Printing is a **navigation**, not an RPC: `/api/print/*` answers with a
 * finished HTML document that calls `window.print()` on load. Keeping the URLs
 * here means a button and its route can never disagree about the path or the
 * query-parameter names.
 */

export const PRINT_FINANCE_PATH = "/api/print/finance";
export const PRINT_STOCK_OPNAME_PATH = "/api/print/stock-opname";
export const PRINT_PROCUREMENT_SURAT_JALAN_PATH = "/api/print/procurement/surat-jalan";
export const PRINT_PROCUREMENT_INVOICE_PATH = "/api/print/procurement/invoice";
export const PRINT_TRANSFER_SURAT_JALAN_PATH = "/api/print/transfer/surat-jalan";
export const PRINT_TRANSFER_INVOICE_PATH = "/api/print/transfer/invoice";
export const PRINT_WASTE_PATH = "/api/print/waste";
export const EXPORT_WASTE_PATH = "/api/export/waste";

/**
 * Query flag asking for the preparation sheet: the same surat jalan, with the
 * Qty column left empty so it can be filled in by hand.
 */
export const PRINT_BLANK_QTY_PARAM = "blankQty";

/** Filters the printable finance report can be narrowed by. */
export interface FinancePrintLinkFilters {
  dateFrom?: string;
  dateTo?: string;
  branchId?: string;
  channel?: string;
}

/**
 * URL of the printable finance report. Empty filters are dropped, so a URL
 * without a query string means "everything", never `dateFrom=undefined`.
 */
export function financePrintUrl(filters: FinancePrintLinkFilters): string {
  const params = new URLSearchParams();
  if (filters.dateFrom) params.set("dateFrom", filters.dateFrom);
  if (filters.dateTo) params.set("dateTo", filters.dateTo);
  if (filters.branchId) params.set("branchId", filters.branchId);
  if (filters.channel) params.set("channel", filters.channel);
  const query = params.toString();
  return query ? `${PRINT_FINANCE_PATH}?${query}` : PRINT_FINANCE_PATH;
}

/** URL of the printable stock-opname sheet for one stock opname. */
export function stockOpnamePrintUrl(soId: string): string {
  return documentUrl(PRINT_STOCK_OPNAME_PATH, "soId", soId);
}

/** Surat jalan (delivery note) for one procurement. */
export function procurementSuratJalanPrintUrl(
  procurementId: string,
  options: { blankQty?: boolean } = {},
): string {
  const url = documentUrl(PRINT_PROCUREMENT_SURAT_JALAN_PATH, "procurementId", procurementId);
  return options.blankQty ? `${url}&${PRINT_BLANK_QTY_PARAM}=1` : url;
}

/**
 * Whether a print request asks for the blank-quantity preparation sheet.
 * Mirrors `procurementSuratJalanPrintUrl`, so the button and the route can never
 * disagree about the flag or its value.
 */
export function wantsBlankQtySheet(params: URLSearchParams): boolean {
  return params.get(PRINT_BLANK_QTY_PARAM) === "1";
}

/** Invoice for one procurement. */
export function procurementInvoicePrintUrl(procurementId: string): string {
  return documentUrl(PRINT_PROCUREMENT_INVOICE_PATH, "procurementId", procurementId);
}

/** Surat jalan for one branch-to-branch stock transfer. */
export function transferSuratJalanPrintUrl(transferId: string): string {
  return documentUrl(PRINT_TRANSFER_SURAT_JALAN_PATH, "transferId", transferId);
}

/** Invoice for one branch-to-branch stock transfer. */
export function transferInvoicePrintUrl(transferId: string): string {
  return documentUrl(PRINT_TRANSFER_INVOICE_PATH, "transferId", transferId);
}

/**
 * Filters shared by the waste report's two output formats: the printable
 * recap and the Excel download. Keeping one filter type means the two buttons
 * on `/waste` always ask for the same slice of data.
 */
export interface WastePrintLinkFilters {
  dateFrom?: string;
  dateTo?: string;
  branchId?: string;
  category?: string;
  status?: string;
  search?: string;
  noInvestigation?: boolean;
}

/**
 * Build a query string from the same filter set for either waste output.
 * Empty filters are dropped — a URL without a query means "everything the
 * caller is allowed to see", never `dateFrom=undefined`.
 */
function wasteQuery(filters: WastePrintLinkFilters): string {
  const params = new URLSearchParams();
  if (filters.dateFrom) params.set("dateFrom", filters.dateFrom);
  if (filters.dateTo) params.set("dateTo", filters.dateTo);
  if (filters.branchId) params.set("branchId", filters.branchId);
  if (filters.category) params.set("category", filters.category);
  if (filters.status) params.set("status", filters.status);
  if (filters.search) params.set("search", filters.search);
  if (filters.noInvestigation) params.set("noInvestigation", "true");
  return params.toString();
}

/** Printable (Save as PDF) per-item waste report. */
export function wastePrintUrl(filters: WastePrintLinkFilters): string {
  const query = wasteQuery(filters);
  return query ? `${PRINT_WASTE_PATH}?${query}` : PRINT_WASTE_PATH;
}

/** Excel download of the same per-item waste report. */
export function wasteExportUrl(filters: WastePrintLinkFilters): string {
  const query = wasteQuery(filters);
  return query ? `${EXPORT_WASTE_PATH}?${query}` : EXPORT_WASTE_PATH;
}

/**
 * One document, one identifying query parameter. Relative on purpose: the print
 * window must stay same-origin so the session cookie rides along.
 */
function documentUrl(path: string, param: string, value: string): string {
  return `${path}?${new URLSearchParams({ [param]: value }).toString()}`;
}
