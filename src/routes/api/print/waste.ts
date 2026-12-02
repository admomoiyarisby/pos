import { createFileRoute } from "@tanstack/react-router";
import { buildWastePrintHtml } from "#/lib/server/waste-report";
import { printFailureResponse, printHtmlResponse } from "#/lib/server/print-response";

/**
 * Printable (Save as PDF) per-item waste report, as a plain GET document.
 *
 * The report carries the caller's filters in the URL so it is reloadable and
 * shareable, and the server re-checks branch scope before reading anything —
 * the same contract as `/api/print/finance`.
 */
export const Route = createFileRoute("/api/print/waste")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { searchParams } = new URL(request.url);
        try {
          return printHtmlResponse(
            await buildWastePrintHtml({
              dateFrom: searchParams.get("dateFrom") ?? undefined,
              dateTo: searchParams.get("dateTo") ?? undefined,
              branchId: searchParams.get("branchId") ?? undefined,
              category: searchParams.get("category") ?? undefined,
              status: searchParams.get("status") ?? undefined,
              search: searchParams.get("search") ?? undefined,
              noInvestigation: searchParams.get("noInvestigation") ?? undefined,
            }),
          );
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          return printFailureResponse(error);
        }
      },
    },
  },
});
