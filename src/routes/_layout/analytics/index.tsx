import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import RoleGuard from "#/components/RoleGuard";
import { usePageTitle } from "#/hooks/usePageTitle";
import { getSalesAnalytics } from "#/lib/server/finance";
import { formatRp, formatRpShort, toDateInputValue } from "#/lib/utils";
import { getBranches } from "#/lib/server/branches";
import { channelLabel } from "#/lib/order-channels";
import { ORDER_STATUS_VALUES } from "#/db/schema";
import type { OrderStatus } from "#/lib/order-lifecycle";
import {
  DEFAULT_SALES_STATUS_SCOPE,
  SALES_STATUS_SCOPE_OPTIONS,
  dashboardSearchSchema,
  resolveDashboardSearch,
  salesStatusScopeCaption,
  shiftIsoDay,
} from "#/lib/dashboard-range";
import type { DashboardPeriod, DashboardSearch, SalesStatusScope } from "#/lib/dashboard-range";
import type { UnknownRecord } from "#/lib/unknown-record";
import DashboardFilterBar from "#/components/dashboard/DashboardFilterBar";
import { BarChart3, AlertCircle, RefreshCw, Calendar, PieChart as PieIcon } from "lucide-react";
import { Button } from "#/components/ui/button";
import { Skeleton } from "#/components/ui/skeleton";
import { barX, defineChart, stack } from "@tanstack/charts";
import { scaleBand } from "@tanstack/charts/scales/band";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import { tooltip } from "@tanstack/charts/tooltip";
import { Chart } from "@tanstack/charts/react";
import { pie, polar, radialArc } from "@tanstack/charts/polar";

const COLORS = ["#0088FE", "#00C49F", "#FFBB28", "#FF8042", "#8884d8", "#82ca9d"];

/** Void never enters an aggregate, so the chart only ever shows the pipeline. */
type DisplayOrderStatus = Exclude<OrderStatus, "Void">;

const ORDER_STATUS_ORDER: DisplayOrderStatus[] = ORDER_STATUS_VALUES.filter(
  function (status): status is DisplayOrderStatus {
    return status !== "Void";
  },
);

const STATUS_LABELS = {
  New: "Baru",
  Processing: "Diproses",
  "In Delivery": "Dikirim",
  Completed: "Selesai",
} satisfies Record<DisplayOrderStatus, string>;

const STATUS_COLORS = {
  New: "#0088FE",
  Processing: "#FFBB28",
  "In Delivery": "#A855F7",
  Completed: "#00C49F",
} satisfies Record<DisplayOrderStatus, string>;

export const Route = createFileRoute("/_layout/analytics/")({
  validateSearch: (search: UnknownRecord) => dashboardSearchSchema.parse(search),
  component: AnalyticsPage,
  loader: async () => {
    const branches = await getBranches({ data: {} });
    return { branches };
  },
});

function AnalyticsPage() {
  const { branches } = Route.useLoaderData();
  const navigate = Route.useNavigate();
  const search = Route.useSearch();
  const range = useMemo(() => resolveDashboardSearch(search), [search]);
  const branchId = search.branch;
  const statusScope = search.status ?? DEFAULT_SALES_STATUS_SCOPE;

  const updateSearch = function (patch: Partial<DashboardSearch>) {
    void navigate({
      search: function (prev) {
        const next: DashboardSearch = { ...prev, ...patch };
        if (!next.period) delete next.period;
        if (!next.from) delete next.from;
        if (!next.to) delete next.to;
        if (!next.branch) delete next.branch;
        if (!next.status) delete next.status;
        return next;
      },
      replace: true,
    });
  };

  function handleStatusChange(next: string) {
    const option = SALES_STATUS_SCOPE_OPTIONS.find((entry) => entry.value === next);
    if (!option) return;
    // "all" is the default, so it stays out of the URL like the other filters.
    updateSearch({
      status: option.value === DEFAULT_SALES_STATUS_SCOPE ? undefined : option.value,
    });
  }

  function handlePeriodChange(period: DashboardPeriod) {
    if (period === "custom") {
      updateSearch({ period: "custom", from: range.from, to: range.to });
      return;
    }
    updateSearch({ period, from: undefined, to: undefined });
  }

  function handleFromChange(from: string) {
    if (!from) {
      updateSearch({ period: "custom", from: undefined });
      return;
    }
    const to = range.to ?? toDateInputValue(new Date());
    updateSearch({ period: "custom", from, to: from > to ? from : to });
  }

  function handleToChange(to: string) {
    if (!to) {
      updateSearch({ period: "custom", to: undefined });
      return;
    }
    const from = range.from ?? shiftIsoDay(to, -29);
    updateSearch({ period: "custom", from: to < from ? to : from, to });
  }

  const {
    data: analytics,
    isPending,
    isError,
    error,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ["analytics", range.from ?? "all", range.to ?? "all", branchId ?? "all", statusScope],
    queryFn: () =>
      getSalesAnalytics({
        data: { dateFrom: range.from, dateTo: range.to, branchId, status: statusScope },
      }),
    placeholderData: keepPreviousData,
  });

  usePageTitle("Dashboard Analitik", "Analisis penjualan & performa");

  // Sorted by value so the legend order matches the arcs: an unsorted legend
  // left the reader matching colours by eye, which fails outright on the thin
  // slices (Cash, TikTok).
  const channelData = useMemo(() => {
    const rows = analytics?.channelData ?? [];
    const total = rows.reduce((sum, row) => sum + row.total, 0);
    return rows
      .map((row) => ({
        name: channelLabel(row.channel),
        value: row.total,
        count: row.count,
        share: total > 0 ? row.total / total : 0,
      }))
      .sort((a, b) => b.value - a.value);
  }, [analytics]);
  const channelTotal = channelData.reduce((sum, row) => sum + row.value, 0);
  const channelOrderCount = channelData.reduce((sum, row) => sum + row.count, 0);

  // Same population as the donut, split by status. Channels are ordered by
  // their total (matching the donut) and statuses by the pipeline, so the stack
  // reads Baru → Diproses → Dikirim → Selesai from the baseline out.
  const statusBreakdown = useMemo(() => {
    const rows = (analytics?.statusBreakdown ?? []).map((row) => ({
      id: `${row.channel}:${row.status}`,
      channel: channelLabel(row.channel),
      status: row.status,
      label: STATUS_LABELS[row.status],
      total: row.total,
      count: row.count,
    }));
    const channelTotals = new Map<string, number>();
    for (const row of rows) {
      channelTotals.set(row.channel, (channelTotals.get(row.channel) ?? 0) + row.total);
    }
    return rows.sort((a, b) => {
      const byTotal = (channelTotals.get(b.channel) ?? 0) - (channelTotals.get(a.channel) ?? 0);
      if (byTotal !== 0) return byTotal;
      return ORDER_STATUS_ORDER.indexOf(a.status) - ORDER_STATUS_ORDER.indexOf(b.status);
    });
  }, [analytics]);
  const presentStatuses = ORDER_STATUS_ORDER.filter((status) =>
    statusBreakdown.some((row) => row.status === status),
  );
  const topSales = analytics?.topSales ?? [];
  const menuSales = analytics?.menuSales ?? [];
  const modifierSales = analytics?.modifierSales ?? [];
  const modifierSalesUnknown = analytics?.modifierSalesUnknown ?? 0;
  const modifierRevenue = modifierSales.reduce((sum, row) => sum + row.revenue, 0);
  const modifierHpp = modifierSales.reduce((sum, row) => sum + row.hpp, 0);
  const modifierMargin = modifierRevenue - modifierHpp;
  const topSalesChartData = topSales.map((t) => ({
    recipeId: t.recipeId,
    name: t.name.length > 15 ? t.name.slice(0, 15) + "..." : t.name,
    qty: t.totalQty,
    revenue: t.totalRevenue,
  }));
  const isPageEmpty = !isPending && !isError && channelData.length === 0 && menuSales.length === 0;

  const channelDonutDefinition = useMemo(() => {
    const slices = pie(channelData, {
      value: "value",
      gapAngle: (5 * Math.PI) / 180,
    });
    return defineChart({
      marks: [
        polar({
          radiusRatio: 0.62,
          scales: {
            angle: null,
            radius: null,
          },
          marks: [
            radialArc(slices, {
              key: "name",
              color: "name",
              innerRadius: ({ radius }) => radius * 0.75,
            }),
          ],
        }),
      ],
      scales: { x: null, y: null },
      color: {
        domain: channelData.map((d) => d.name),
        range: COLORS,
      },
      margin: 0,
      theme: { muted: "var(--color-muted-foreground)" },
      tooltip: {
        use: tooltip,
        items: [
          { field: "name", label: "Channel" },
          {
            id: "revenue",
            label: "Nilai pesanan",
            text: (point) => formatRp(point.datum.value),
          },
          {
            id: "count",
            label: "Pesanan",
            text: (point) => `${point.datum.count.toLocaleString("id-ID")} pesanan`,
          },
          {
            id: "share",
            label: "Porsi",
            text: (point) => `${(point.datum.share * 100).toFixed(1)}%`,
          },
        ],
      },
    });
  }, [channelData]);

  const statusChartDefinition = useMemo(
    () =>
      defineChart({
        marks: [
          barX(statusBreakdown, {
            x: "total",
            y: "channel",
            z: "status",
            color: "status",
            key: "id",
            layout: stack({ order: [...ORDER_STATUS_ORDER] }),
            radius: 3,
            inset: 2,
          }),
        ],
        scales: {
          x: {
            scale: scaleLinear,
            nice: true,
            grid: true,
            axis: {
              line: false,
              ticks: { size: 0, format: (value) => formatRpShort(Number(value)) },
              tickLabels: { fontSize: 10 },
            },
          },
          y: {
            scale: () => scaleBand<string>().padding(0.3),
            axis: { line: false, ticks: { size: 0 }, tickLabels: { fontSize: 11 } },
          },
        },
        color: {
          domain: [...ORDER_STATUS_ORDER],
          range: ORDER_STATUS_ORDER.map((status) => STATUS_COLORS[status]),
        },
        theme: {
          grid: "var(--color-border)",
          muted: "var(--color-muted-foreground)",
        },
        tooltip: {
          use: tooltip,
          items: [
            { field: "channel", label: "Channel" },
            { field: "label", label: "Status" },
            {
              id: "total",
              label: "Nilai pesanan",
              text: (point) => formatRp(point.datum.total),
            },
            {
              id: "count",
              label: "Pesanan",
              text: (point) => `${point.datum.count.toLocaleString("id-ID")} pesanan`,
            },
          ],
        },
      }),
    [statusBreakdown],
  );

  const topSalesDefinition = useMemo(
    () =>
      defineChart({
        marks: [
          barX(topSalesChartData, {
            x: "qty",
            y: "name",
            fill: "#0088FE",
            radius: 4,
            inset: 2,
            key: "recipeId",
          }),
        ],
        scales: {
          x: {
            scale: scaleLinear,
            nice: true,
            grid: true,
            axis: { line: false, ticks: { size: 0 }, tickLabels: { fontSize: 10 } },
          },
          y: {
            scale: () => scaleBand<string>().padding(0.3),
            axis: { line: false, ticks: { size: 0 }, tickLabels: { fontSize: 11 } },
          },
        },
        theme: {
          grid: "var(--color-border)",
          muted: "var(--color-muted-foreground)",
        },
        tooltip: {
          use: tooltip,
          items: [{ id: "qty", label: "Qty Terjual", text: (point) => String(point.xValue) }],
        },
      }),
    [topSalesChartData],
  );

  function handleResetRange() {
    updateSearch({ period: "30d", from: undefined, to: undefined });
  }

  return (
    <RoleGuard allowedRoles={["super_admin", "auditor"]}>
      <div className="space-y-6">
        <DashboardFilterBar
          period={range.period}
          from={range.from}
          to={range.to}
          branchId={branchId}
          branches={branches}
          showBranchFilter={branches.length > 1}
          dateLabel={range.dateLabel}
          isFetching={isFetching}
          onPeriodChange={handlePeriodChange}
          onFromChange={handleFromChange}
          onToChange={handleToChange}
          onBranchChange={function (nextBranch) {
            updateSearch({ branch: nextBranch || undefined });
          }}
          onRefresh={function () {
            void refetch();
          }}
        >
          <div className="space-y-1">
            <label
              htmlFor="analytics-status"
              className="text-[11px] font-medium text-muted-foreground"
            >
              Status
            </label>
            <select
              id="analytics-status"
              value={statusScope}
              onChange={(event) => handleStatusChange(event.target.value)}
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm sm:w-52"
            >
              {SALES_STATUS_SCOPE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        </DashboardFilterBar>

        {analytics && analytics.voidOrders.count > 0 && (
          <p className="text-xs text-muted-foreground">
            {`${analytics.voidOrders.count.toLocaleString("id-ID")} pesanan void${
              analytics.voidOrders.amount > 0 ? ` (${formatRp(analytics.voidOrders.amount)})` : ""
            } tidak dihitung pada halaman ini.`}
          </p>
        )}

        {isPending ? (
          <AnalyticsSkeleton />
        ) : isError ? (
          <ErrorState
            message={error instanceof Error ? error.message : undefined}
            onRetry={() => refetch()}
          />
        ) : isPageEmpty ? (
          <EmptyState
            scope={statusScope}
            onResetRange={handleResetRange}
            onResetStatus={() => handleStatusChange(DEFAULT_SALES_STATUS_SCOPE)}
          />
        ) : (
          <>
            {/* Channel Distribution */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div className="rounded-lg border p-4">
                <h3 className="text-sm font-semibold">Distribusi Channel</h3>
                <p className="mb-4 text-xs text-muted-foreground">
                  Nilai pesanan, sebelum potongan platform · {range.dateLabel} ·{" "}
                  {salesStatusScopeCaption(statusScope)}
                </p>
                {channelData.length === 0 ? (
                  <ChartEmpty
                    icon={<PieIcon className="h-5 w-5 text-muted-foreground" />}
                    message="Belum ada data channel pada rentang ini"
                  />
                ) : (
                  <>
                    <div className="relative h-64">
                      <Chart
                        definition={channelDonutDefinition}
                        height={256}
                        ariaLabel="Distribusi channel pada rentang tanggal terpilih"
                      />
                      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
                        <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
                          Total
                        </span>
                        <span className="text-sm font-semibold tabular-nums">
                          {formatRpShort(channelTotal)}
                        </span>
                        <span className="text-[10px] text-muted-foreground">
                          {channelOrderCount.toLocaleString("id-ID")} pesanan
                        </span>
                      </div>
                    </div>
                    <div className="mt-2 flex flex-wrap justify-center gap-x-3 gap-y-1">
                      {channelData.map((c, i) => (
                        <div key={c.name} className="flex items-center gap-1 text-xs tabular-nums">
                          <span
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{ backgroundColor: COLORS[i % COLORS.length] }}
                          />
                          <span>{c.name}</span>
                          <span className="text-muted-foreground">{formatRpShort(c.value)}</span>
                          <span className="text-muted-foreground">
                            · {c.count.toLocaleString("id-ID")} pesanan
                          </span>
                        </div>
                      ))}
                    </div>
                    {/* Same words as the ledger, so the reader knows which page
                        holds the payout-based number without leaving a doubt.
                        Channels without a typed payout fall back to POS net
                        (ADR 0028), so the sentence names both bases. */}
                    <p className="mt-3 border-t pt-2 text-xs text-muted-foreground">
                      Omzet setelah potongan platform — atau net POS bila payout belum diinput:{" "}
                      <Link
                        to="/finance"
                        className="font-medium text-foreground underline decoration-muted-foreground/40 underline-offset-4 hover:decoration-foreground"
                      >
                        Finance › Ledger Harian
                      </Link>
                    </p>
                  </>
                )}
              </div>

              {/* Top Sales */}
              <div className="rounded-lg border p-4">
                <h3 className="text-sm font-semibold">Top Sales (Qty)</h3>
                <p className="mb-4 text-xs text-muted-foreground">
                  Kuantitas menu terjual langsung · add-on dihitung di rincian bawah ·{" "}
                  {range.dateLabel} · {salesStatusScopeCaption(statusScope)}
                </p>
                {topSales.length === 0 ? (
                  <ChartEmpty
                    icon={<BarChart3 className="h-5 w-5 text-muted-foreground" />}
                    message="Belum ada data menu pada rentang ini"
                  />
                ) : (
                  <div className="h-64">
                    <Chart
                      definition={topSalesDefinition}
                      height={256}
                      ariaLabel="Top menu berdasarkan kuantitas terjual pada rentang tanggal terpilih"
                    />
                  </div>
                )}
              </div>
            </div>

            {/* Channel × status. Platform channels arrive `Completed` from the
                import, so their bar is one block; the POS channel is where an
                order can still be in flight, and this is the only place on the
                page that says so. */}
            {statusBreakdown.length > 0 && (
              <div className="rounded-lg border p-4">
                <h3 className="text-sm font-semibold">Status Pesanan per Channel</h3>
                <p className="mb-4 text-xs text-muted-foreground">
                  Nilai pesanan menurut status · {range.dateLabel} ·{" "}
                  {salesStatusScopeCaption(statusScope)}
                </p>
                <div className="h-64">
                  <Chart
                    definition={statusChartDefinition}
                    height={256}
                    ariaLabel="Komposisi status pesanan per channel"
                  />
                </div>
                <div className="mt-2 flex flex-wrap justify-center gap-x-3 gap-y-1">
                  {presentStatuses.map((status) => (
                    <div key={status} className="flex items-center gap-1 text-xs">
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: STATUS_COLORS[status] }}
                      />
                      {STATUS_LABELS[status]}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Full menu breakdown. The chart above stays a top-10 read so its
                labels remain legible; this table is the complete list the
                admin reconciles against Data Penjualan. Add-on portions are
                counted from recipe-kind modifiers, which never become order
                items of their own (e.g. Ice Tea added to a rice bowl). */}
            <div>
              <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold">Rincian Semua Menu</h3>
                  <p className="text-xs text-muted-foreground">
                    Langsung = item yang dijual sebagai menu · Add-on = porsi yang terjual lewat
                    modifier · {range.dateLabel} · {salesStatusScopeCaption(statusScope)}
                  </p>
                </div>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {menuSales.length.toLocaleString("id-ID")} menu
                </span>
              </div>

              {/* Mobile cards — at md (768px) the fixed 16rem sidebar plus p-6
                  leaves ~464px, less than the table's min-w-[560px], so cards
                  own everything below lg. */}
              <div className="lg:hidden space-y-2.5 -mx-4 px-4">
                {menuSales.length === 0 ? (
                  <div className="rounded-xl border bg-card p-3.5 shadow-xs text-center text-sm text-muted-foreground">
                    Belum ada data menu pada rentang ini
                  </div>
                ) : (
                  menuSales.map((item) => (
                    <div key={item.recipeId} className="rounded-xl border bg-card p-3.5 shadow-xs">
                      <div className="truncate font-medium">{item.name}</div>
                      <div className="mt-0.5 text-xs text-muted-foreground">
                        {item.category ?? "Tanpa kategori"}
                      </div>
                      <div className="mt-2.5 grid grid-cols-3 gap-2 border-t pt-2.5">
                        <div className="min-w-0">
                          <div className="text-xs text-muted-foreground">Langsung</div>
                          <div className="mt-0.5 text-sm font-semibold tabular-nums">
                            {item.directQty.toLocaleString("id-ID")}
                          </div>
                        </div>
                        <div className="min-w-0">
                          <div className="text-xs text-muted-foreground">Add-on</div>
                          <div className="mt-0.5 text-sm font-semibold tabular-nums">
                            {item.addonQty.toLocaleString("id-ID")}
                          </div>
                        </div>
                        <div className="min-w-0 text-right">
                          <div className="text-xs text-muted-foreground">Total</div>
                          <div className="mt-0.5 text-sm font-semibold tabular-nums">
                            {item.totalQty.toLocaleString("id-ID")}
                          </div>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>

              {/* Desktop table */}
              <div className="hidden lg:block rounded-md border overflow-x-auto">
                <table className="w-full text-sm min-w-[560px]">
                  <thead className="border-b bg-muted/50">
                    <tr>
                      <th className="px-4 py-3 text-left font-medium">Menu</th>
                      <th className="px-4 py-3 text-left font-medium">Kategori</th>
                      <th className="px-4 py-3 text-right font-medium">Langsung</th>
                      <th className="px-4 py-3 text-right font-medium">Add-on</th>
                      <th className="px-4 py-3 text-right font-medium">Total Porsi</th>
                    </tr>
                  </thead>
                  <tbody>
                    {menuSales.length === 0 ? (
                      <tr>
                        <td
                          colSpan={5}
                          className="px-4 py-8 text-center text-sm text-muted-foreground"
                        >
                          Belum ada data menu pada rentang ini
                        </td>
                      </tr>
                    ) : (
                      menuSales.map((item) => (
                        <tr key={item.recipeId} className="border-b">
                          <td className="px-4 py-3">{item.name}</td>
                          <td className="px-4 py-3 text-muted-foreground">
                            {item.category ?? "-"}
                          </td>
                          <td className="px-4 py-3 text-right tabular-nums">
                            {item.directQty.toLocaleString("id-ID")}
                          </td>
                          <td className="px-4 py-3 text-right tabular-nums">
                            {item.addonQty.toLocaleString("id-ID")}
                          </td>
                          <td className="px-4 py-3 text-right font-medium tabular-nums">
                            {item.totalQty.toLocaleString("id-ID")}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Modifier sales — only rows with a sale-time snapshot (ADR 0039). */}
            <div>
              <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold">Modifier Terjual</h3>
                  <p className="text-xs text-muted-foreground">
                    Omzet {formatRp(modifierRevenue)} · HPP {formatRp(modifierHpp)} · Margin{" "}
                    {formatRp(modifierMargin)}. Hanya transaksi dengan snapshot harga (ADR 0039);
                    transaksi lama tanpa snapshot tidak dihitung.
                    {modifierSalesUnknown > 0 ? (
                      <span className="block">
                        {modifierSalesUnknown.toLocaleString("id-ID")} porsi modifier lama belum
                        punya snapshot harga dan tidak masuk tabel ini.
                      </span>
                    ) : null}
                  </p>
                </div>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {modifierSales.length.toLocaleString("id-ID")} modifier
                </span>
              </div>

              {modifierSales.length === 0 ? (
                <div className="rounded-xl border bg-card p-3.5 text-center text-sm text-muted-foreground">
                  Belum ada penjualan modifier dengan snapshot harga pada rentang ini.
                </div>
              ) : (
                <>
                  <div className="lg:hidden space-y-2.5 -mx-4 px-4">
                    {modifierSales.map((item) => (
                      <div
                        key={item.modifierId}
                        className="rounded-xl border bg-card p-3.5 shadow-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="truncate font-medium">{item.name}</div>
                            <div className="mt-0.5 text-xs text-muted-foreground">
                              {item.groupName ?? "Tanpa grup"}
                            </div>
                          </div>
                          <div className="text-right">
                            <div className="text-xs text-muted-foreground">Qty</div>
                            <div className="text-sm font-semibold tabular-nums">
                              {item.quantity.toLocaleString("id-ID")}
                            </div>
                          </div>
                        </div>
                        <div className="mt-2.5 grid grid-cols-3 gap-2 border-t pt-2.5">
                          <div className="min-w-0">
                            <div className="text-xs text-muted-foreground">Omzet</div>
                            <div className="mt-0.5 text-sm tabular-nums">
                              {formatRp(item.revenue)}
                            </div>
                          </div>
                          <div className="min-w-0">
                            <div className="text-xs text-muted-foreground">HPP</div>
                            <div className="mt-0.5 text-sm tabular-nums">{formatRp(item.hpp)}</div>
                          </div>
                          <div className="min-w-0 text-right">
                            <div className="text-xs text-muted-foreground">Margin</div>
                            <div
                              className={`mt-0.5 text-sm font-semibold tabular-nums ${
                                item.margin >= 0 ? "text-emerald-600" : "text-destructive"
                              }`}
                            >
                              {formatRp(item.margin)}
                            </div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="hidden lg:block rounded-md border overflow-x-auto">
                    <table className="w-full text-sm min-w-[720px]">
                      <thead className="border-b bg-muted/50">
                        <tr>
                          <th className="px-4 py-3 text-left font-medium">Modifier</th>
                          <th className="px-4 py-3 text-left font-medium">Grup</th>
                          <th className="px-4 py-3 text-right font-medium">Qty</th>
                          <th className="px-4 py-3 text-right font-medium">Omzet</th>
                          <th className="px-4 py-3 text-right font-medium">HPP</th>
                          <th className="px-4 py-3 text-right font-medium">Margin</th>
                        </tr>
                      </thead>
                      <tbody>
                        {modifierSales.map((item) => (
                          <tr key={item.modifierId} className="border-b">
                            <td className="px-4 py-3">{item.name}</td>
                            <td className="px-4 py-3 text-muted-foreground">
                              {item.groupName ?? "-"}
                            </td>
                            <td className="px-4 py-3 text-right tabular-nums">
                              {item.quantity.toLocaleString("id-ID")}
                            </td>
                            <td className="px-4 py-3 text-right tabular-nums">
                              {formatRp(item.revenue)}
                            </td>
                            <td className="px-4 py-3 text-right tabular-nums">
                              {formatRp(item.hpp)}
                            </td>
                            <td
                              className={`px-4 py-3 text-right font-medium tabular-nums ${
                                item.margin >= 0 ? "text-emerald-600" : "text-destructive"
                              }`}
                            >
                              {formatRp(item.margin)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>

            {/* Hourly Heatmap */}
            {/* {hourlyData && hourlyData.length > 0 && (
              <div className="rounded-lg border p-4">
                <h3 className="text-sm font-semibold mb-4">Beban Kerja Dapur per Jam</h3>
                <div className="h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={(() => {
                        const filled: { hour: string; count: number; revenue: number }[] = [];
                        for (let h = 0; h < 24; h++) {
                          const found = hourlyData.find((d: { hour: number }) => d.hour === h);
                          filled.push({
                            hour: h.toString().padStart(2, "0") + ":00",
                            count: found ? found.count : 0,
                            revenue: found ? found.revenue : 0,
                          });
                        }
                        return filled;
                      })()}
                      margin={{ top: 5, right: 20, left: 0, bottom: 5 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" />
                      <XAxis dataKey="hour" tick={{ fontSize: 10 }} interval={2} />
                      <YAxis tick={{ fontSize: 11 }} />
                      <Tooltip
                        formatter={(value: any) => formatRp(value)}
                        labelFormatter={(label: any) => `Jam ${label}`}
                      />
                      <Bar dataKey="count" fill="#8884d8" radius={[2, 2, 0, 0]} name="Pesanan" />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            )} */}
          </>
        )}
      </div>
    </RoleGuard>
  );
}

function AnalyticsSkeleton() {
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="rounded-lg border p-4 space-y-3">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-64 w-full" />
        </div>
        <div className="rounded-lg border p-4 space-y-3">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-64 w-full" />
        </div>
      </div>
      <div className="rounded-md border p-4 space-y-3">
        <Skeleton className="h-4 w-40" />
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-10 w-full" />
        ))}
      </div>
    </div>
  );
}

function ErrorState({ message, onRetry }: { message?: string; onRetry: () => void }) {
  return (
    <div className="rounded-lg border border-dashed p-8 text-center">
      <div className="mx-auto h-12 w-12 rounded-full bg-muted flex items-center justify-center mb-3">
        <AlertCircle className="h-6 w-6 text-muted-foreground" />
      </div>
      <h3 className="font-semibold text-foreground mb-1">Gagal memuat analitik</h3>
      <p className="text-sm text-muted-foreground mb-4">
        {message ?? "Periksa rentang tanggal dan koneksi, lalu coba lagi."}
      </p>
      <Button variant="outline" onClick={onRetry}>
        <RefreshCw className="h-4 w-4" />
        Coba lagi
      </Button>
    </div>
  );
}

function EmptyState({
  scope,
  onResetRange,
  onResetStatus,
}: {
  scope: SalesStatusScope;
  onResetRange: () => void;
  onResetStatus: () => void;
}) {
  return (
    <div className="rounded-lg border border-dashed p-8 text-center">
      <div className="mx-auto h-12 w-12 rounded-full bg-muted flex items-center justify-center mb-3">
        <BarChart3 className="h-6 w-6 text-muted-foreground" />
      </div>
      <h3 className="font-semibold text-foreground mb-1">Tidak ada penjualan pada filter ini</h3>
      <p className="text-sm text-muted-foreground mb-4">
        Coba perluas rentang tanggal, pilih cabang lain, atau muat semua status pesanan.
      </p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button variant="outline" onClick={onResetRange}>
          <Calendar className="h-4 w-4" />
          Reset rentang ke 30 hari terakhir
        </Button>
        {scope !== DEFAULT_SALES_STATUS_SCOPE && (
          <Button variant="outline" onClick={onResetStatus}>
            Tampilkan semua status
          </Button>
        )}
      </div>
    </div>
  );
}

function ChartEmpty({ icon, message }: { icon: React.ReactNode; message: string }) {
  return (
    <div className="h-64 flex flex-col items-center justify-center text-center gap-2">
      {icon}
      <p className="text-sm text-muted-foreground">{message}</p>
    </div>
  );
}
