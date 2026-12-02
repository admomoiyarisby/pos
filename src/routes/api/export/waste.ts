import { createFileRoute } from "@tanstack/react-router";
import { buildWasteReportXlsx, wasteReportFilename } from "#/lib/server/waste-report-xlsx";
import { printFailureResponse } from "#/lib/server/print-response";

const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * Excel download of the same per-item waste recap the print button shows.
 * The response is a real attachment so a click never navigates away from
 * `/waste`, and `cache-control: no-store` keeps a stale report off proxies.
 */
export const Route = createFileRoute("/api/export/waste")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { searchParams } = new URL(request.url);
        const filters = {
          dateFrom: searchParams.get("dateFrom") ?? undefined,
          dateTo: searchParams.get("dateTo") ?? undefined,
          branchId: searchParams.get("branchId") ?? undefined,
          category: searchParams.get("category") ?? undefined,
          status: searchParams.get("status") ?? undefined,
          search: searchParams.get("search") ?? undefined,
          noInvestigation: searchParams.get("noInvestigation") ?? undefined,
        };
        try {
          const bytes = await buildWasteReportXlsx(filters);
          return new Response(bytes, {
            headers: {
              "content-type": XLSX_CONTENT_TYPE,
              "content-disposition": `attachment; filename="${wasteReportFilename(filters)}"`,
              "cache-control": "no-store",
            },
          });
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          return printFailureResponse(error);
        }
      },
    },
  },
});
