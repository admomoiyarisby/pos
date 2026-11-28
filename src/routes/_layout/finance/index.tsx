import { createFileRoute } from "@tanstack/react-router";
import { useState, useMemo, useCallback, Fragment } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "#/lib/auth-context";
import RoleGuard from "#/components/RoleGuard";
import { ShiftCashDetail } from "#/components/pos/ShiftCashDetail";
import { IngredientUsageSection } from "#/components/finance/IngredientUsageSection";
import { usePageTitle } from "#/hooks/usePageTitle";
import Modal from "#/components/ui/Modal";
import MoneyInput from "#/components/MoneyInput";
import DateInput from "#/components/DateInput";
import {
  getDailyPnl,
  getDailyHppBreakdown,
  getManualFinanceEntries,
  type ManualFinanceEntry,
  getOmzetBreakdown,
  getShiftCashVariance,
  getChannelPnl,
  type ChannelPnlRow,
  getDailyIngredientUsage,
  upsertDailyOverride,
  upsertChannelRevenue,
  createManualRevenue,
  createChannelRevenue,
  createManualExpense,
} from "#/lib/server/finance";
import { summarizePnl, type ChannelPnlLine, type DailyPnl } from "#/lib/finance-pnl";
import type { MenuCogsRow } from "#/lib/finance-hpp";
import { getBrokenStock } from "#/lib/server/waste";
import { getBranches } from "#/lib/server/branches";
import {
  ChevronRight,
  Check,
  Printer,
  Package,
  CalendarDays,
  Wallet,
  PackageX,
} from "lucide-react";
import { z } from "zod";
import { barX, defineChart } from "@tanstack/charts";
import { scaleBand } from "@tanstack/charts/scales/band";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import { tooltip } from "@tanstack/charts/tooltip";
import { Chart } from "@tanstack/charts/react";
import { ORDER_CHANNEL_VALUES } from "#/db/schema";
import { formatRp, formText } from "#/lib/utils";
import {
  currentDateValue,
  currentMonthValue,
  lastDayOfMonth,
  recentMonths,
  weeksInMonth,
} from "#/lib/report-period";
import { openPrintDocument } from "#/lib/print-window";
import { financePrintUrl } from "#/lib/print-links";
import { toast } from "sonner";

export const Route = createFileRoute("/_layout/finance/")({
  component: FinancePage,
  loader: async () => {
    const branches = await getBranches({ data: {} });
    // The default month is a Jakarta calendar fact. The server runs in UTC, so
    // reading `now.getMonth()` here would seed `initialDaily` with last month's
    // rows for the first seven hours of every month.
    const ym = currentMonthValue();
    const [year, month] = ym.split("-").map(Number);
    const lastDay = lastDayOfMonth(year, month);
    const daily = await getDailyPnl({
      data: { dateFrom: `${ym}-01`, dateTo: `${ym}-${String(lastDay).padStart(2, "0")}` },
    });
    return { branches, daily };
  },
});

type PeriodType = "bulanan" | "mingguan" | "harian";

const CHANNELS = [
  { label: "Semua", value: "" },
  { label: "Cash", value: "Dine-in" },
  { label: "Gojek", value: "Gofood" },
  { label: "Grab", value: "Grabfood" },
  { label: "Shopee", value: "ShopeeFood" },
  { label: "TikTok", value: "TikTok" },
  { label: "Perlengkapan", value: "Perlengkapan" },
];

// The one line in the breakdown that is not an ingredient: HPP recorded on
// orders that carry no item composition (manual "Data Penjualan" entries,
// post-hoc totalCogs edits, items with no usable cost). Shown explicitly so
// that money is never silently attributed to, say, rice.
const UNALLOCATED_LABEL = "Tidak teralokasi";

// HPP-per-bahan breakdown for a single day. The content is shared by the
// desktop table row and the mobile day card, so both stay in sync.
function HppBreakdownContent({
  branchId,
  date,
  channel,
}: {
  branchId: string;
  date: string;
  channel: string;
}) {
  const { data, isLoading } = useQuery({
    queryKey: ["daily-hpp-breakdown", date, branchId, channel],
    queryFn: () =>
      getDailyHppBreakdown({
        data: { branchId: branchId || undefined, date, channel: channel || undefined },
      }),
  });

  if (isLoading) {
    return <p className="text-sm text-muted-foreground">Memuat rincian HPP per bahan…</p>;
  }

  const rows = data?.rows ?? [];
  const unallocated = data?.unallocated ?? 0;

  if (rows.length === 0 && unallocated === 0) {
    return <p className="text-sm text-muted-foreground">Tidak ada rincian bahan untuk hari ini.</p>;
  }

  const dateStr = new Date(date + "T00:00:00").toLocaleDateString("id-ID", {
    day: "numeric",
    month: "long",
  });

  return (
    <>
      <div className="text-xs font-medium text-muted-foreground mb-2">
        Rincian HPP per Bahan — {dateStr}
        <span className="ml-2 normal-case">(nilai biaya, bukan jumlah fisik)</span>
      </div>
      <div className="grid grid-cols-1 gap-x-8 gap-y-0 sm:grid-cols-2">
        {rows.map((d) => (
          <div
            key={d.ingredientId}
            className="flex items-center justify-between text-sm py-1 border-b border-border/40"
          >
            <span className="truncate pr-2">{d.name}</span>
            <span className="tabular-nums font-medium shrink-0">{formatRp(d.cost)}</span>
          </div>
        ))}
        {unallocated !== 0 && (
          <div className="flex items-center justify-between text-sm py-1 border-b border-border/40">
            <span className="truncate pr-2 text-amber-600">{UNALLOCATED_LABEL}</span>
            <span className="tabular-nums font-medium shrink-0 text-amber-600">
              {formatRp(unallocated)}
            </span>
          </div>
        )}
      </div>
      <div className="flex justify-end mt-2 pt-2 border-t text-sm font-semibold">
        Total HPP: <span className="tabular-nums ml-2">{formatRp(data?.totalCogs ?? 0)}</span>
      </div>
    </>
  );
}

function HppBreakdownRow({
  branchId,
  date,
  channel,
}: {
  branchId: string;
  date: string;
  channel: string;
}) {
  return (
    <tr className="bg-muted/30">
      <td colSpan={7} className="px-4 py-3">
        <HppBreakdownContent branchId={branchId} date={date} channel={channel} />
      </td>
    </tr>
  );
}

// Ranked horizontal bar of ingredient cost contributions for one day (and
// optionally one channel). Horizontal because ingredient names are long and
// the costs span orders of magnitude — a ranked bar makes the biggest drivers
// readable at a glance, where a pie/donut would collapse into slivers.
const HPP_CHART_TOP_N = 12;

function HppCompositionChart({ data }: { data: { name: string; cost: number }[] }) {
  const chartData = useMemo(() => data.slice(0, HPP_CHART_TOP_N), [data]);
  const height = Math.max(200, chartData.length * 30 + 48);

  const definition = useMemo(
    () =>
      defineChart({
        marks: [
          barX(chartData, {
            x: "cost",
            y: "name",
            fill: "var(--color-chart-1)",
            radius: 4,
            inset: 2,
            key: "name",
          }),
        ],
        scales: {
          x: {
            scale: scaleLinear,
            nice: true,
            grid: true,
            axis: {
              line: false,
              ticks: { size: 0, format: (value) => formatRp(Number(value)) },
              tickLabels: { fontSize: 10 },
            },
          },
          y: {
            scale: () => scaleBand<string>().padding(0.28),
            axis: { line: false, ticks: { size: 0 }, tickLabels: { fontSize: 11 } },
          },
        },
        theme: {
          grid: "var(--color-border)",
          muted: "var(--color-muted-foreground)",
        },
        tooltip: {
          use: tooltip,
          items: [{ id: "cost", label: "HPP", text: (point) => formatRp(Number(point.xValue)) }],
        },
      }),
    [chartData],
  );

  return (
    <div style={{ width: "100%", height }} className="min-w-0">
      <Chart definition={definition} height={height} ariaLabel="Kontribusi HPP per bahan" />
    </div>
  );
}

// The per-menu table is the diagnostic half of the HPP drill-down: the
// ingredient rows are scaled to the frozen total, so they agree with it whatever
// it says. Comparing each menu's frozen HPP to the same lines at today's prices
// is what shows a sale that was priced with a bad ingredient cost.
const MENU_DIVERGENCE_RATIO = 0.5;

function isMenuDivergent(ratio: number | null): boolean {
  return ratio !== null && Math.abs(ratio) >= MENU_DIVERGENCE_RATIO;
}

function HppMenuTable({ rows }: { rows: MenuCogsRow[] }) {
  if (rows.length === 0) return null;
  const divergent = rows.filter((r) => isMenuDivergent(r.ratio)).length;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold">HPP per Menu</h3>
        <p className="text-xs text-muted-foreground">
          Dicatat saat transaksi vs harga bahan sekarang
          {divergent > 0 && ` · ${divergent} menu menyimpang`}
        </p>
      </div>
      <div className="rounded-lg border overflow-x-auto">
        <table className="w-full text-sm min-w-[520px]">
          <thead>
            <tr className="border-b bg-muted/50 text-xs text-muted-foreground">
              <th className="py-2 px-3 text-left font-medium">Menu</th>
              <th className="py-2 px-3 text-right font-medium w-16">Qty</th>
              <th className="py-2 px-3 text-right font-medium w-28">HPP/unit dicatat</th>
              <th className="py-2 px-3 text-right font-medium w-28">HPP/unit sekarang</th>
              <th className="py-2 px-3 text-right font-medium w-28">Selisih</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const flagged = isMenuDivergent(r.ratio);
              return (
                <tr key={r.recipeId} className={flagged ? "border-b bg-amber-500/5" : "border-b"}>
                  <td className="py-1.5 px-3">{r.name}</td>
                  <td className="py-1.5 px-3 text-right tabular-nums text-muted-foreground">
                    {r.quantity}
                  </td>
                  <td
                    className={`py-1.5 px-3 text-right tabular-nums ${flagged ? "font-medium text-amber-700 dark:text-amber-400" : ""}`}
                  >
                    {formatRp(r.quantity > 0 ? r.cogsFrozen / r.quantity : 0)}
                  </td>
                  <td className="py-1.5 px-3 text-right tabular-nums">
                    {formatRp(r.quantity > 0 ? r.cogsCurrent / r.quantity : 0)}
                  </td>
                  <td
                    className={`py-1.5 px-3 text-right tabular-nums ${flagged ? "font-medium text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`}
                  >
                    {r.delta === 0
                      ? "—"
                      : `${r.delta > 0 ? "+" : "−"}${formatRp(Math.abs(r.delta))}`}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        HPP tercatat tidak ikut berubah saat harga bahan diperbaiki. Baris disorot bila selisihnya ≥
        50%; menu dengan bahan salah harga menyimpang bersamaan.
      </p>
    </div>
  );
}

// HPP drill-down. The ledger's HPP number is Σ orders.totalCogs, persisted at
// sale time — it cannot be recomputed from today's BOM because discounts,
// modifiers, exclusions and BOGO all shaped it. The server re-resolves each
// order item's frozen composition and scales that item's shares to its own
// recorded COGS, then reports whatever the day total could not attribute as an
// explicit "Tidak teralokasi" line instead of smearing it over ingredients.
function HppDetailModal({
  open,
  onClose,
  branchId,
  date,
  channel,
}: {
  open: boolean;
  onClose: () => void;
  branchId: string;
  date: string;
  channel: string;
}) {
  const { data, isLoading } = useQuery({
    queryKey: ["daily-hpp-breakdown", date, branchId, channel],
    queryFn: () =>
      getDailyHppBreakdown({
        data: { branchId: branchId || undefined, date, channel: channel || undefined },
      }),
    enabled: open,
  });

  const rows = data?.rows ?? [];
  const unallocated = data?.unallocated ?? 0;
  const totalCogs = data?.totalCogs ?? 0;
  const porsi = (cost: number) =>
    totalCogs > 0 ? `${((cost / totalCogs) * 100).toFixed(1)}%` : "—";

  const dateStr = date
    ? new Date(date + "T00:00:00").toLocaleDateString("id-ID", {
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
      })
    : "";

  const isEmpty = !isLoading && rows.length === 0 && unallocated === 0;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Rincian HPP — ${channel ? channelLabelOf(channel) : "Semua Channel"}`}
      size="3xl"
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-sm text-muted-foreground">{dateStr}</p>
          <p className="text-sm">
            Total HPP <span className="font-semibold tabular-nums">{formatRp(totalCogs)}</span>
          </p>
        </div>

        {isLoading ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            Memuat rincian HPP per bahan…
          </p>
        ) : isEmpty ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            Tidak ada rincian bahan untuk periode ini.
          </p>
        ) : (
          <>
            <HppMenuTable rows={data?.menus ?? []} />

            {rows.length > 0 && <HppCompositionChart data={rows} />}

            <div className="rounded-lg border overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/50 text-xs text-muted-foreground">
                    <th className="py-2 px-3 text-left font-medium">Bahan</th>
                    <th className="py-2 px-3 text-left font-medium w-28">Kategori</th>
                    <th className="py-2 px-3 text-right font-medium w-32">HPP</th>
                    <th className="py-2 px-3 text-right font-medium w-20">Porsi</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((d) => (
                    <tr key={d.ingredientId} className="border-b">
                      <td className="py-1.5 px-3">{d.name}</td>
                      <td className="py-1.5 px-3 text-muted-foreground">{d.category || "—"}</td>
                      <td className="py-1.5 px-3 text-right tabular-nums">{formatRp(d.cost)}</td>
                      <td className="py-1.5 px-3 text-right tabular-nums text-muted-foreground">
                        {porsi(d.cost)}
                      </td>
                    </tr>
                  ))}
                  {unallocated !== 0 && (
                    <tr className="bg-amber-500/5">
                      <td className="py-1.5 px-3 font-medium text-amber-700 dark:text-amber-400">
                        {UNALLOCATED_LABEL}
                      </td>
                      <td className="py-1.5 px-3 text-muted-foreground">—</td>
                      <td className="py-1.5 px-3 text-right tabular-nums text-amber-700 dark:text-amber-400">
                        {formatRp(unallocated)}
                      </td>
                      <td className="py-1.5 px-3 text-right tabular-nums text-amber-700 dark:text-amber-400">
                        {porsi(unallocated)}
                      </td>
                    </tr>
                  )}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 font-semibold">
                    <td className="py-2 px-3" colSpan={2}>
                      Total HPP
                    </td>
                    <td className="py-2 px-3 text-right tabular-nums">{formatRp(totalCogs)}</td>
                    <td className="py-2 px-3 text-right tabular-nums">100%</td>
                  </tr>
                </tfoot>
              </table>
            </div>

            <p className="text-xs text-muted-foreground">
              HPP dari biaya yang dibekukan saat transaksi, bukan harga hari ini. Penjualan tanpa
              rincian item masuk &quot;{UNALLOCATED_LABEL}&quot;.
              {rows.length > HPP_CHART_TOP_N &&
                ` Grafik: ${HPP_CHART_TOP_N} bahan terbesar; tabel: semua.`}
            </p>
          </>
        )}
      </div>
    </Modal>
  );
}

// Label channel konsisten dengan CHANNELS di atas (value internal → label UI).
const CHANNEL_LABELS = {
  Gofood: "Gojek",
  Grabfood: "Grab",
  ShopeeFood: "Shopee",
  TikTok: "TikTok",
  "Dine-in": "Cash",
  Perlengkapan: "Perlengkapan",
} as const; // SAFETY: `in` guard narrows the key to the literal union before lookup;
// unknown channels fall back to the raw value.
const channelLabelOf = (channel: string) =>
  channel in CHANNEL_LABELS ? CHANNEL_LABELS[channel as keyof typeof CHANNEL_LABELS] : channel;

// Inline Omzet Real input per table row: type the payout, hit save. The cell
// remounts (via key at the call site) whenever the stored value changes, so
// the field always shows what is saved. Revenue is per-branch: saving without
// a selected branch toasts guidance instead of writing anywhere ambiguous.
function RealInputCell({
  branchId,
  tanggal,
  channel,
  current,
}: {
  branchId: string | undefined;
  tanggal: string;
  channel: string;
  current: number | null;
}) {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const canEdit = user?.role !== "auditor";
  // Untouched cells start null (nothing to save) even though the input shows
  // "Rp 0": with the POS fallback (ADR 0028) an accidental save of 0 would
  // otherwise mean "this channel earned nothing" and wipe the fallback omzet.
  const [amount, setAmount] = useState<number | null>(current);
  const saveMutation = useMutation({
    mutationFn: upsertChannelRevenue,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["channel-pnl"] });
      void queryClient.invalidateQueries({ queryKey: ["daily-pnl"] });
      void queryClient.invalidateQueries({ queryKey: ["omzet-breakdown"] });
      void queryClient.invalidateQueries({ queryKey: ["manual-finance-entries"] });
      toast.success("Omzet Real tersimpan");
    },
    onError: (error: Error) => {
      toast.error("Gagal menyimpan Omzet Real", { description: error.message });
    },
  });

  return (
    <div className="flex items-center justify-end gap-1">
      {canEdit ? (
        <>
          <MoneyInput
            defaultValue={current ?? 0}
            onChange={setAmount}
            className="h-8 min-w-0 flex-1 px-2 text-right text-xs"
            aria-label={`Omzet Real ${channelLabelOf(channel)} ${tanggal}`}
          />
          <button
            type="button"
            disabled={saveMutation.isPending || amount === null || amount === current}
            onClick={() => {
              if (!branchId) {
                toast.error("Pilih cabang terlebih dahulu untuk menginput Omzet Real");
                return;
              }
              if (amount === null) return;
              void saveMutation.mutateAsync({
                data: {
                  branchId,
                  date: tanggal,
                  channel: z.enum(ORDER_CHANNEL_VALUES).parse(channel),
                  amount,
                },
              });
            }}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground text-sm disabled:opacity-40"
            title="Simpan Omzet Real"
            aria-label={`Simpan Omzet Real ${channelLabelOf(channel)} ${tanggal}`}
          >
            <Check className="h-4 w-4" />
          </button>
        </>
      ) : (
        <span className="text-xs tabular-nums text-muted-foreground">
          {current == null ? "—" : formatRp(current)}
        </span>
      )}
    </div>
  );
}

// Signed day-level omzet adjustment (ADR 0028). Unlike the channel payouts this
// has no channel, so it is edited only when the ledger is not channel-filtered.
// MoneyInput is unsigned by design; a negative adjustment has to survive, so the
// field accepts a leading minus and parses the rest as Rupiah digits.
function SignedAmountInput({
  defaultValue,
  onChange,
  ariaLabel,
  className,
}: {
  defaultValue: number;
  onChange: (value: number | null) => void;
  ariaLabel: string;
  className?: string;
}) {
  const [text, setText] = useState(String(defaultValue));
  return (
    <input
      type="text"
      inputMode="numeric"
      value={text}
      aria-label={ariaLabel}
      onChange={(e) => {
        const cleaned = e.target.value.replace(/[^\d-]/g, "").replace(/(?!^)-/g, "");
        setText(cleaned);
        onChange(cleaned === "" || cleaned === "-" ? null : Number(cleaned));
      }}
      className={className}
    />
  );
}

function AdjustmentCell({
  branchId,
  tanggal,
  current,
}: {
  branchId: string | undefined;
  tanggal: string;
  current: number;
}) {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const canEdit = user?.role !== "auditor";
  const [amount, setAmount] = useState<number | null>(current);
  const saveMutation = useMutation({
    mutationFn: upsertDailyOverride,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["daily-pnl"] });
      void queryClient.invalidateQueries({ queryKey: ["omzet-breakdown"] });
      toast.success("Penyesuaian tersimpan");
    },
    onError: (error: Error) => {
      toast.error("Gagal menyimpan penyesuaian", { description: error.message });
    },
  });

  return (
    <div className="flex items-center justify-end gap-1">
      {canEdit ? (
        <>
          <SignedAmountInput
            defaultValue={current}
            onChange={setAmount}
            ariaLabel={`Penyesuaian omzet ${tanggal}`}
            className="h-8 w-32 rounded-md border border-input bg-background px-2 text-right text-xs tabular-nums"
          />
          <button
            type="button"
            disabled={saveMutation.isPending || amount === null || amount === current}
            onClick={() => {
              if (!branchId) {
                toast.error("Pilih cabang terlebih dahulu untuk mengubah penyesuaian");
                return;
              }
              if (amount === null) return;
              void saveMutation.mutateAsync({
                data: { branchId, date: tanggal, field: "omzet_adjustment", value: amount },
              });
            }}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground text-sm disabled:opacity-40"
            title="Simpan penyesuaian harian"
            aria-label={`Simpan penyesuaian omzet ${tanggal}`}
          >
            <Check className="h-4 w-4" />
          </button>
        </>
      ) : (
        <span className="text-xs tabular-nums text-muted-foreground">{formatRp(current)}</span>
      )}
    </div>
  );
}

const marginClass = (margin: number | null) =>
  margin === null ? "text-muted-foreground" : margin >= 0 ? "text-emerald-600" : "text-destructive";

// A null margin (omzet of zero or no POS orders) reads as 0.0%, not a dash:
// the column always carries a number, including for an explicit payout of 0.
const formatMargin = (margin: number | null) => `${((margin ?? 0) * 100).toFixed(1)}%`;

// The Per Channel tab keeps its empty-cell rule: no Omzet Real input at all is
// still "—", but a typed zero is a value and must read 0.0%.
const formatRealMargin = (real: number | null, margin: number | null) =>
  real === null ? "—" : formatMargin(margin);

const formatSignedRp = (value: number) =>
  value < 0 ? `−${formatRp(Math.abs(value))}` : `${value > 0 ? "+" : ""}${formatRp(value)}`;

// Per-channel P&L for one ledger day (ADR 0028). Each row pairs the POS figure
// with the typed payout; omzet is the payout where present, POS net otherwise.
// The payout cell is the same RealInputCell as the Per Channel sub-tab, so both
// views write through one store. Shared by the desktop row expansion and the
// mobile day card.
function ChannelDayTable({
  day,
  branchId,
  channelFiltered,
  onShowHpp,
}: {
  day: DailyPnl;
  branchId: string | undefined;
  channelFiltered: boolean;
  onShowHpp?: (channel: string) => void;
}) {
  if (day.channels.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">Belum ada penjualan per channel hari ini.</p>
    );
  }

  return (
    <div>
      <div className="mb-2 text-xs font-medium text-muted-foreground">
        Omzet per Channel — payout yang diinput, net POS bila belum diinput
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-sm">
          <thead>
            <tr className="border-b text-xs text-muted-foreground">
              <th className="py-1.5 pr-2 text-left font-medium">Channel</th>
              <th className="py-1.5 px-2 text-right font-medium w-16">Order</th>
              <th
                className="py-1.5 px-2 text-right font-medium w-32"
                title="Net POS: setelah diskon merchant + MDR model"
              >
                Omzet POS
              </th>
              <th className="py-1.5 px-2 text-right font-medium w-44">Payout (Omzet)</th>
              <th className="py-1.5 px-2 text-right font-medium w-32">HPP</th>
              <th className="py-1.5 px-2 text-right font-medium w-32">Gross Profit</th>
              <th className="py-1.5 px-2 text-right font-medium w-20">Margin</th>
              <th className="py-1.5 pl-2 text-right font-medium w-32">Selisih</th>
            </tr>
          </thead>
          <tbody>
            {day.channels.map((line: ChannelPnlLine) => (
              <tr key={line.channel} className="border-b border-border/50">
                <td className="py-1.5 pr-2 font-medium">
                  {channelLabelOf(line.channel)}
                  {line.source === "pos" && (
                    <span
                      className="ml-1.5 rounded bg-muted px-1 py-0.5 text-[10px] font-normal text-muted-foreground"
                      title="Belum ada input payout — omzet memakai net POS"
                    >
                      POS
                    </span>
                  )}
                </td>
                <td className="py-1.5 px-2 text-right tabular-nums text-muted-foreground">
                  {line.orderCount}
                </td>
                <td className="py-1.5 px-2 text-right tabular-nums">{formatRp(line.netSales)}</td>
                <td className="py-1.5 px-2">
                  <RealInputCell
                    key={`${line.date}-${line.channel}-${line.payout ?? "empty"}`}
                    branchId={branchId}
                    tanggal={line.date}
                    channel={line.channel}
                    current={line.payout}
                  />
                </td>
                <td className="py-1.5 px-2 text-right tabular-nums">
                  {onShowHpp ? (
                    <button
                      type="button"
                      onClick={() => onShowHpp(line.channel)}
                      className="rounded underline decoration-dotted decoration-muted-foreground/60 underline-offset-2 transition-colors hover:text-primary hover:decoration-primary"
                      title="Lihat rincian HPP per bahan channel ini"
                    >
                      {formatRp(line.hpp)}
                    </button>
                  ) : (
                    formatRp(line.hpp)
                  )}
                </td>
                <td className="py-1.5 px-2 text-right tabular-nums">
                  {formatRp(line.grossProfit)}
                </td>
                <td className={`py-1.5 px-2 text-right tabular-nums ${marginClass(line.margin)}`}>
                  {formatMargin(line.margin)}
                </td>
                <td
                  className={`py-1.5 pl-2 text-right tabular-nums ${
                    line.gap === null
                      ? "text-muted-foreground"
                      : line.gap > 0
                        ? "text-amber-600"
                        : ""
                  }`}
                  title="Payout − net POS. Negatif = potongan platform yang tidak termodelkan; positif = payout di atas net POS (perlu dicek)."
                >
                  {line.gap === null ? "—" : formatSignedRp(line.gap)}
                </td>
              </tr>
            ))}
            {day.adjustment !== 0 && (
              <tr className="border-b border-border/50">
                <td className="py-1.5 pr-2 font-medium">Penyesuaian harian</td>
                <td className="py-1.5 px-2 text-right text-muted-foreground">—</td>
                <td className="py-1.5 px-2 text-right text-muted-foreground">—</td>
                <td className="py-1.5 px-2 text-right tabular-nums text-muted-foreground">—</td>
                <td className="py-1.5 px-2 text-right text-muted-foreground">—</td>
                <td className="py-1.5 px-2 text-right tabular-nums">
                  {formatSignedRp(day.adjustment)}
                </td>
                <td className="py-1.5 px-2 text-right text-muted-foreground">—</td>
                <td className="py-1.5 pl-2 text-right text-muted-foreground">—</td>
              </tr>
            )}
            <tr className="font-semibold">
              <td className="py-1.5 pr-2">Total</td>
              <td className="py-1.5 px-2 text-right tabular-nums">{day.orderCount}</td>
              <td className="py-1.5 px-2 text-right tabular-nums">{formatRp(day.posNet)}</td>
              <td className="py-1.5 px-2 text-right tabular-nums">{formatRp(day.payout)}</td>
              <td className="py-1.5 px-2 text-right tabular-nums">
                {onShowHpp ? (
                  <button
                    type="button"
                    onClick={() =>
                      onShowHpp(day.channels.length === 1 ? day.channels[0].channel : "")
                    }
                    className="rounded underline decoration-dotted decoration-muted-foreground/60 underline-offset-2 transition-colors hover:text-primary hover:decoration-primary"
                    title="Lihat rincian HPP per bahan"
                  >
                    {formatRp(day.hpp)}
                  </button>
                ) : (
                  formatRp(day.hpp)
                )}
              </td>
              <td className="py-1.5 px-2 text-right tabular-nums">{formatRp(day.grossProfit)}</td>
              <td className={`py-1.5 px-2 text-right tabular-nums ${marginClass(day.margin)}`}>
                {formatMargin(day.margin)}
              </td>
              <td className="py-1.5 pl-2 text-right text-muted-foreground">—</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          Omzet dipakai: <span className="font-medium text-foreground">{formatRp(day.omzet)}</span>
          {day.adjustment !== 0 && <> (termasuk penyesuaian {formatSignedRp(day.adjustment)})</>}
        </span>
        {!channelFiltered && (
          <span className="flex items-center gap-2">
            <span>Penyesuaian harian</span>
            <AdjustmentCell
              key={`${day.date}-${day.adjustment}`}
              branchId={branchId}
              tanggal={day.date}
              current={day.adjustment}
            />
          </span>
        )}
      </div>
    </div>
  );
}

function ChannelDayRow({
  day,
  branchId,
  channelFiltered,
  onShowHpp,
}: {
  day: DailyPnl;
  branchId: string | undefined;
  channelFiltered: boolean;
  onShowHpp?: (channel: string) => void;
}) {
  return (
    <tr className="bg-muted/30">
      <td colSpan={7} className="px-4 py-3">
        <ChannelDayTable
          day={day}
          branchId={branchId}
          channelFiltered={channelFiltered}
          onShowHpp={onShowHpp}
        />
      </td>
    </tr>
  );
}

// ── Breakdown per Channel: Channel × HPP × Omzet POS × Omzet Real × Margin %
//
// Omzet Real HANYA dari Input Revenue (Per Channel) — sel kosong (—) bila
// belum diinput, dan Margin ikut kosong. Margin = (Omzet Real − HPP) /
// Omzet Real. Subtotal/total mengagregasi sel yang ada inputnya saja.
// Dilayar sebagai satu tabel per tanggal (grup per hari) + baris total per
// hari. Dipakai bersama desktop (tabel) dan mobile (kartu per hari).
function ChannelPnlSection({
  rows,
  branchId,
  onShowHpp,
}: {
  rows: ChannelPnlRow[];
  branchId: string | undefined;
  onShowHpp?: (date: string, channel: string) => void;
}) {
  const byDate = useMemo(() => {
    const map = new Map<string, ChannelPnlRow[]>();
    for (const r of rows) {
      const list = map.get(r.tanggal) ?? [];
      list.push(r);
      map.set(r.tanggal, list);
    }
    return map;
  }, [rows]);

  if (rows.length === 0) {
    return (
      <div className="rounded-xl border border-dashed bg-muted/20 p-8 text-center">
        <p className="text-sm font-medium">Belum ada penjualan per channel</p>
        <p className="mt-1 text-xs text-muted-foreground">
          Order POS yang masuk akan ter breakdown di sini per channel.
        </p>
      </div>
    );
  }

  // Agregat atas sel yang punya input: Omzet Real = Σ input yang ada (null
  // bila tidak ada satu pun), margin dihitung atas HPP sel-sel itu saja agar
  // channel yang belum diinput tidak mengecilkan margin channel yang sudah.
  const sumReal = (list: ChannelPnlRow[]) => {
    let real = 0;
    let hppOfReal = 0;
    let hasReal = false;
    for (const r of list) {
      if (r.omzetReal !== null) {
        real += r.omzetReal;
        hppOfReal += r.hpp;
        hasReal = true;
      }
    }
    return {
      real: hasReal ? real : null,
      margin: hasReal && real > 0 ? (real - hppOfReal) / real : null,
    };
  };

  // Total seluruh periode (semua tanggal & channel).
  const totals = rows.reduce(
    (acc, r) => ({
      orderCount: acc.orderCount + r.orderCount,
      grossSales: acc.grossSales + r.grossSales,
      hpp: acc.hpp + r.hpp,
      discountAndMdr: acc.discountAndMdr + r.discountAndMdr,
      netSales: acc.netSales + r.netSales,
    }),
    { orderCount: 0, grossSales: 0, hpp: 0, discountAndMdr: 0, netSales: 0 },
  );
  const totalReal = sumReal(rows);

  return (
    <div className="space-y-3">
      {/* Desktop: satu tabel dengan grup baris per tanggal */}
      <div className="hidden md:block rounded-lg border overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50">
                <th className="text-left py-2.5 px-3 font-medium">Tanggal</th>
                <th className="text-left py-2.5 px-3 font-medium">Channel</th>
                <th className="text-right py-2.5 px-3 font-medium w-20">Order</th>
                <th className="text-right py-2.5 px-3 font-medium w-32">HPP</th>
                <th className="text-right py-2.5 px-3 font-medium w-32">Penjualan POS</th>
                <th className="text-right py-2.5 px-3 font-medium w-44">Omzet Real</th>
                <th className="text-right py-2.5 px-3 font-medium w-24">Margin %</th>
              </tr>
            </thead>
            <tbody>
              {[...byDate.entries()].map(([tanggal, dayRows]) => {
                const dayTotals = dayRows.reduce(
                  (acc, r) => ({
                    orderCount: acc.orderCount + r.orderCount,
                    grossSales: acc.grossSales + r.grossSales,
                    hpp: acc.hpp + r.hpp,
                    discountAndMdr: acc.discountAndMdr + r.discountAndMdr,
                    netSales: acc.netSales + r.netSales,
                  }),
                  { orderCount: 0, grossSales: 0, hpp: 0, discountAndMdr: 0, netSales: 0 },
                );
                const dayReal = sumReal(dayRows);
                return (
                  <Fragment key={tanggal}>
                    {dayRows.map((r, i) => (
                      <tr key={`${r.tanggal}-${r.channel}`} className="border-b hover:bg-muted/40">
                        <td className="py-2 px-3 whitespace-nowrap">
                          {i === 0
                            ? new Date(tanggal + "T00:00:00").toLocaleDateString("id-ID", {
                                weekday: "short",
                                day: "numeric",
                                month: "short",
                              })
                            : ""}
                        </td>
                        <td className="py-2 px-3 font-medium">{channelLabelOf(r.channel)}</td>
                        <td className="py-2 px-3 text-right tabular-nums text-muted-foreground">
                          {r.orderCount}
                        </td>
                        <td className="py-2 px-3 text-right tabular-nums">
                          {onShowHpp ? (
                            <button
                              type="button"
                              onClick={() => onShowHpp(r.tanggal, r.channel)}
                              className="rounded underline decoration-dotted decoration-muted-foreground/60 underline-offset-2 transition-colors hover:text-primary hover:decoration-primary"
                              title="Lihat rincian HPP per bahan channel ini"
                            >
                              {formatRp(r.hpp)}
                            </button>
                          ) : (
                            formatRp(r.hpp)
                          )}
                        </td>
                        <td className="py-2 px-3 text-right tabular-nums">
                          {formatRp(r.grossSales)}
                        </td>
                        <td className="py-2 px-3 text-right tabular-nums font-medium">
                          <RealInputCell
                            key={`${r.tanggal}-${r.channel}-${r.omzetReal ?? "empty"}`}
                            branchId={branchId}
                            tanggal={r.tanggal}
                            channel={r.channel}
                            current={r.omzetReal}
                          />
                        </td>
                        <td
                          className={`py-2 px-3 text-right tabular-nums ${
                            r.margin !== null && r.margin >= 0
                              ? "text-emerald-600"
                              : r.margin !== null
                                ? "text-destructive"
                                : "text-muted-foreground"
                          }`}
                        >
                          {formatRealMargin(r.omzetReal, r.margin)}
                        </td>
                      </tr>
                    ))}
                    {/* Subtotal per tanggal */}
                    <tr className="border-b bg-muted/40 font-semibold">
                      <td className="py-2 px-3" colSpan={2}></td>
                      <td className="py-2 px-3 text-right tabular-nums">{dayTotals.orderCount}</td>
                      <td className="py-2 px-3 text-right tabular-nums">
                        {formatRp(dayTotals.hpp)}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums">
                        {formatRp(dayTotals.grossSales)}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums">
                        {dayReal.real !== null ? (
                          formatRp(dayReal.real)
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums">
                        {formatRealMargin(dayReal.real, dayReal.margin)}
                      </td>
                    </tr>
                  </Fragment>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="border-t-2 font-semibold bg-muted/40">
                <td className="py-2.5 px-3" colSpan={2}>
                  TOTAL PERIODE
                </td>
                <td className="py-2.5 px-3 text-right tabular-nums">{totals.orderCount}</td>
                <td className="py-2.5 px-3 text-right tabular-nums">{formatRp(totals.hpp)}</td>
                <td className="py-2.5 px-3 text-right tabular-nums">
                  {formatRp(totals.grossSales)}
                </td>
                <td className="py-2.5 px-3 text-right tabular-nums">
                  {totalReal.real !== null ? (
                    formatRp(totalReal.real)
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </td>
                <td className="py-2.5 px-3 text-right tabular-nums">
                  {formatRealMargin(totalReal.real, totalReal.margin)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      {/* Mobile: kartu per tanggal */}
      <div className="md:hidden space-y-2.5">
        {[...byDate.entries()].map(([tanggal, dayRows]) => {
          const dayReal = sumReal(dayRows);
          return (
            <div key={tanggal} className="rounded-xl border bg-card shadow-xs overflow-hidden">
              <div className="flex items-center justify-between gap-3 border-b bg-muted/30 px-3.5 py-2.5">
                <span className="text-sm font-semibold">
                  {new Date(tanggal + "T00:00:00").toLocaleDateString("id-ID", {
                    weekday: "long",
                    day: "numeric",
                    month: "short",
                  })}
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  Margin {formatRealMargin(dayReal.real, dayReal.margin)}
                </span>
              </div>
              <div className="divide-y">
                {dayRows.map((r) => (
                  <div key={`${r.tanggal}-${r.channel}`} className="px-3.5 py-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium">{channelLabelOf(r.channel)}</span>
                      <span
                        className={`text-sm font-semibold tabular-nums ${
                          r.margin !== null && r.margin >= 0
                            ? "text-emerald-600"
                            : r.margin !== null
                              ? "text-destructive"
                              : "text-muted-foreground"
                        }`}
                      >
                        {formatRealMargin(r.omzetReal, r.margin)}
                      </span>
                    </div>
                    <div className="mt-1 grid grid-cols-3 gap-2 text-xs">
                      <div>
                        <div className="text-muted-foreground">HPP</div>
                        {onShowHpp ? (
                          <button
                            type="button"
                            onClick={() => onShowHpp(r.tanggal, r.channel)}
                            className="tabular-nums underline decoration-dotted decoration-muted-foreground/60 underline-offset-2 transition-colors hover:text-primary"
                            title="Lihat rincian HPP per bahan channel ini"
                          >
                            {formatRp(r.hpp)}
                          </button>
                        ) : (
                          <div className="tabular-nums">{formatRp(r.hpp)}</div>
                        )}
                      </div>
                      <div>
                        <div className="text-muted-foreground">Penjualan POS</div>
                        <div className="tabular-nums">{formatRp(r.grossSales)}</div>
                      </div>
                      <div>
                        <div className="text-muted-foreground">Omzet Real</div>
                        <div className="tabular-nums font-medium">
                          <RealInputCell
                            key={`${r.tanggal}-${r.channel}-${r.omzetReal ?? "empty"}`}
                            branchId={branchId}
                            tanggal={r.tanggal}
                            channel={r.channel}
                            current={r.omzetReal}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      <p className="text-xs text-muted-foreground">
        Penjualan POS = Σ totalAmount (kotor, sebelum diskon/MDR). Omzet Real = payout yang diinput
        via Input Revenue (Per Channel); kosong bila belum diinput, dan Margin dihitung dari Omzet
        Real. Ledger Harian memakai payout dengan fallback net POS.
      </p>
    </div>
  );
}

// ── Rincian Stok Keluar moved to #/components/finance/IngredientUsageSection —
// shared with the branch-visible /stok-keluar page so the two stay in sync.

// Omzet derivation for one day: gross → merchant discount → MDR → POS net,
// plus void visibility. The reporting omzet (payout per channel, POS net
// fallback) is the ChannelDayTable directly above; this section only explains
// how the POS side was modelled (ADR 0017 #1).
// Shared by the desktop table row and the mobile day card.
function OmzetBreakdownContent({
  branchId,
  date,
  channel,
}: {
  branchId: string;
  date: string;
  channel: string;
}) {
  const { data, isLoading } = useQuery({
    queryKey: ["omzet-breakdown", date, branchId, channel],
    queryFn: () =>
      getOmzetBreakdown({
        data: { branchId: branchId || undefined, date, channel: channel || undefined },
      }),
  });

  if (isLoading) {
    return <p className="text-sm text-muted-foreground">Memuat rincian omzet…</p>;
  }

  if (!data) {
    return <p className="text-sm text-muted-foreground">Tidak ada rincian omzet.</p>;
  }

  const dateStr = new Date(date + "T00:00:00").toLocaleDateString("id-ID", {
    day: "numeric",
    month: "long",
  });

  return (
    <>
      <div className="text-xs font-medium text-muted-foreground mb-2">
        Rincian Omzet — {dateStr} ({data.orderCount} pesanan)
        {data.voidCount > 0 && (
          <span className="ml-2 text-amber-600">
            Void: {data.voidCount} ({formatRp(data.voidAmount)}) — tidak dihitung
          </span>
        )}
      </div>
      {/* Gross → net derivation (ADR 0017 #1) */}
      <div className="mb-2 space-y-0.5 text-sm">
        <div className="flex justify-between">
          <span className="text-muted-foreground">Total Penjualan (Gross)</span>
          <span className="tabular-nums">{formatRp(data.grossSales)}</span>
        </div>
        {data.merchantDiscount > 0 && (
          <div className="flex justify-between">
            <span className="text-muted-foreground">Diskon Merchant</span>
            <span className="tabular-nums">−{formatRp(data.merchantDiscount)}</span>
          </div>
        )}
        {data.mdrFee > 0 && (
          <div className="flex justify-between">
            <span className="text-muted-foreground">MDR</span>
            <span className="tabular-nums">−{formatRp(data.mdrFee)}</span>
          </div>
        )}
        <div className="flex justify-between">
          <span className="text-muted-foreground">Net Sales (Order)</span>
          <span className="tabular-nums">{formatRp(data.orderNetSales)}</span>
        </div>
      </div>
      <div className="flex flex-wrap justify-end gap-x-4 gap-y-1 mt-2 pt-2 border-t text-sm">
        {data.adjustment !== 0 && (
          <span className="text-blue-600">
            Penyesuaian harian:{" "}
            <span className="tabular-nums font-medium">{formatSignedRp(data.adjustment)}</span>
          </span>
        )}
        <span className="font-semibold">
          Omzet dipakai: <span className="tabular-nums">{formatRp(data.effectiveOmzet)}</span>
        </span>
      </div>
    </>
  );
}

function OmzetBreakdownRow({
  branchId,
  date,
  channel,
}: {
  branchId: string;
  date: string;
  channel: string;
}) {
  return (
    <tr className="bg-muted/30">
      <td colSpan={7} className="px-4 py-3">
        <OmzetBreakdownContent branchId={branchId} date={date} channel={channel} />
      </td>
    </tr>
  );
}

// Itemized manual entries for one day — each revenue/expense input through
// the finance buttons, with its channel (or "no-channel" for manual revenue).
// All entries are memo-only notes (ADR 0017) — they never enter omzet or the
// P&L. Shared by the desktop table row and the mobile day card.
function ManualBreakdownContent({ entries }: { entries: ManualFinanceEntry[] }) {
  const channelLabel = (channel: string) =>
    CHANNELS.find((c) => c.value === channel)?.label ?? channel;

  if (entries.length === 0) {
    return <p className="text-sm text-muted-foreground">Tidak ada entri manual untuk hari ini.</p>;
  }

  const revenue = entries.filter((e) => e.kind === "revenue").reduce((s, e) => s + e.amount, 0);
  const expense = entries.filter((e) => e.kind === "expense").reduce((s, e) => s + e.amount, 0);

  return (
    <>
      <div className="text-xs font-medium text-muted-foreground mb-2">
        Rincian Entri Manual — {entries.length} entri
      </div>
      <div className="grid grid-cols-1 gap-y-0">
        {entries.map((e) => (
          <div
            key={e.id}
            className="flex items-center justify-between gap-2 text-sm py-1 border-b border-border/40"
          >
            <span className="min-w-0 truncate pr-2">
              <span
                className={`mr-1.5 inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  e.kind === "revenue"
                    ? "bg-emerald-100 text-emerald-700"
                    : "bg-amber-100 text-amber-700"
                }`}
              >
                {e.kind === "revenue" ? "Revenue" : "Expense"}
              </span>
              {e.kind === "revenue"
                ? e.channel
                  ? channelLabel(e.channel)
                  : "No Channel"
                : (e.category ?? "-")}
              {e.notes ? (
                <span className="ml-1.5 text-xs text-muted-foreground">— {e.notes}</span>
              ) : null}
            </span>
            <span
              className={`shrink-0 tabular-nums font-medium ${e.kind === "revenue" ? "text-emerald-600" : "text-amber-600"}`}
            >
              {e.kind === "revenue" ? "+" : "−"}
              {formatRp(e.amount)}
            </span>
          </div>
        ))}
      </div>
      <div className="flex justify-end gap-4 mt-2 pt-2 border-t text-sm font-semibold">
        <span className="text-emerald-600">Revenue: {formatRp(revenue)}</span>
        <span className="text-amber-600">Expense: {formatRp(expense)}</span>
      </div>
    </>
  );
}

function ManualBreakdownRow({ entries }: { entries: ManualFinanceEntry[] }) {
  return (
    <tr className="bg-muted/30">
      <td colSpan={7} className="px-4 py-3">
        <ManualBreakdownContent entries={entries} />
      </td>
    </tr>
  );
}

// Desktop detail row for the Selisih Kas table: wraps the shared per-shift
// cash reconciliation detail in a full-width table cell.
function CashDetailRow({
  shiftId,
  cashFloat,
  expectedCash,
  actualCash,
}: {
  shiftId: string;
  cashFloat: number;
  expectedCash: number;
  actualCash: number;
}) {
  return (
    <tr className="bg-muted/30">
      <td colSpan={8} className="px-4 py-3">
        <ShiftCashDetail
          shiftId={shiftId}
          cashFloat={cashFloat}
          expectedCash={expectedCash}
          actualCash={actualCash}
        />
      </td>
    </tr>
  );
}

// Variance badge shared by the desktop table and the mobile shift card, so a
// mismatch reads identically in both.
function VarianceBadge({ variance }: { variance: number }) {
  if (variance === 0) return <span className="font-medium text-emerald-600">Cocok</span>;
  return (
    <span
      className={`font-medium tabular-nums ${variance > 0 ? "text-amber-600" : "text-destructive"}`}
    >
      {variance > 0 ? "+" : ""}
      {formatRp(variance)}
    </span>
  );
}

function FinancePage() {
  const { branches, daily: initialDaily } = Route.useLoaderData();
  const { user } = useAuth();
  // Auditors hold read grants only; every write below is also refused by the
  // server, but rendering the controls would have them fail on click.
  const canEdit = user?.role !== "auditor";
  const [modalOpen, setModalOpen] = useState(false);
  const [expenseModalOpen, setExpenseModalOpen] = useState(false);
  const [revenueType, setRevenueType] = useState<"manual" | "channel">("manual");
  // Modal dates are controlled so DateInput can render the id-ID text while
  // the hidden `name="date"` field still submits canonical ISO to FormData.
  const [formDate, setFormDate] = useState("");
  const [activeTab, setActiveTab] = useState<"keuangan" | "barang-rusak">("keuangan");
  // Sub-tabs inside the Keuangan tab: ledger (daily rows), per-channel P&L,
  // stock usage recap, cash reconciliation. One focus per view instead of one
  // long scrolling page where everything competes for attention.
  const [subTab, setSubTab] = useState<"ledger" | "channel" | "stok" | "kas">("ledger");

  // Period + filter state. Defaults are Jakarta-pinned so the server render and
  // hydration agree; no client-side correction effects needed.
  const [periodType, setPeriodType] = useState<PeriodType>("bulanan");
  const [selectedMonth, setSelectedMonth] = useState(() => currentMonthValue());
  const [selectedWeek, setSelectedWeek] = useState(0);
  const [harianDateFrom, setHarianDateFrom] = useState(() => currentDateValue());
  const [harianDateTo, setHarianDateTo] = useState(() => currentDateValue());
  const [selectedBranchId, setSelectedBranchId] = useState<string>("");
  const [selectedChannel, setSelectedChannel] = useState<string>("");

  // Expandable HPP row
  const [expandedDay, setExpandedDay] = useState<string | null>(null);
  // HPP drill-down modal: which day + channel the clicked HPP number belongs to.
  const [hppDetail, setHppDetail] = useState<{ date: string; channel: string } | null>(null);
  // Collapsible Stok Keluar detail — defaults open since it now owns a tab.
  const [usageExpanded, setUsageExpanded] = useState(true);
  // Expandable Selisih Kas detail row (per shift)
  const [expandedCashShift, setExpandedCashShift] = useState<string | null>(null);

  const months = useMemo(() => recentMonths(), []);
  const weeks = useMemo(() => {
    const [year, month] = selectedMonth.split("-").map(Number);
    return weeksInMonth(year, month);
  }, [selectedMonth]);

  // Effective date range from period
  const effectiveDateRange = useMemo(() => {
    if (periodType === "bulanan") {
      const [year, month] = selectedMonth.split("-").map(Number);
      const lastDay = lastDayOfMonth(year, month);
      return {
        from: `${selectedMonth}-01`,
        to: `${selectedMonth}-${String(lastDay).padStart(2, "0")}`,
      };
    }
    if (periodType === "mingguan") {
      return { from: weeks[selectedWeek].from, to: weeks[selectedWeek].to };
    }
    // "Harian" is a range too. A cleared date input falls back to the other
    // bound (and then to today) so the query can never become unbounded.
    const today = currentDateValue();
    return {
      from: harianDateFrom || harianDateTo || today,
      to: harianDateTo || harianDateFrom || today,
    };
  }, [periodType, selectedMonth, selectedWeek, harianDateFrom, harianDateTo, weeks]);

  const branchId = selectedBranchId || undefined;
  const channel = selectedChannel || undefined;

  // Breakdown per channel (Channel, HPP, Omzet POS, Omzet Real, Margin %) —
  // selalu agregat semua channel; filter channel di atas hanya menyaring
  // ledger harian, bukan tabel ini.
  const { data: channelPnl } = useQuery({
    queryKey: ["channel-pnl", effectiveDateRange.from, effectiveDateRange.to, branchId],
    queryFn: () =>
      getChannelPnl({
        data: {
          dateFrom: effectiveDateRange.from || undefined,
          dateTo: effectiveDateRange.to || undefined,
          branchId,
        },
      }),
  });

  // Rincian stok keluar per bahan untuk periode terpilih.
  const { data: ingredientUsage, isLoading: usageLoading } = useQuery({
    queryKey: ["ingredient-usage", effectiveDateRange.from, effectiveDateRange.to, branchId],
    queryFn: () =>
      getDailyIngredientUsage({
        data: {
          dateFrom: effectiveDateRange.from || undefined,
          dateTo: effectiveDateRange.to || undefined,
          branchId,
        },
      }),
  });

  const { data: dailyRows } = useQuery({
    queryKey: ["daily-pnl", effectiveDateRange.from, effectiveDateRange.to, branchId, channel],
    queryFn: () =>
      getDailyPnl({
        data: {
          dateFrom: effectiveDateRange.from || undefined,
          dateTo: effectiveDateRange.to || undefined,
          branchId,
          channel,
        },
      }),
    initialData: initialDaily,
  });

  // Broken stock query (for Barang Rusak tab)
  const { data: brokenStockEntries, isLoading: brokenStockLoading } = useQuery({
    queryKey: ["broken-stock", effectiveDateRange.from, effectiveDateRange.to, branchId],
    queryFn: () => getBrokenStock({ data: {} }),
  });

  // Manual ledger entries ("Manual" column): revenues input via "Input Revenue"
  // (manual + per-channel) and expenses via "Input Pengeluaran", grouped by day.
  const { data: manualEntries } = useQuery({
    queryKey: ["manual-finance-entries", effectiveDateRange.from, effectiveDateRange.to, branchId],
    queryFn: () =>
      getManualFinanceEntries({
        data: {
          dateFrom: effectiveDateRange.from!,
          dateTo: effectiveDateRange.to!,
          branchId,
        },
      }),
  });

  const manualByDate = useMemo(() => {
    const map = new Map<string, ManualFinanceEntry[]>();
    for (const e of manualEntries ?? []) {
      const list = map.get(e.date) ?? [];
      list.push(e);
      map.set(e.date, list);
    }
    return map;
  }, [manualEntries]);

  // Net manual total per day — memo-only notes, never part of the Omzet
  // headline (ADR 0017): revenue minus expenses. Same math on both the
  // desktop column and the mobile card so they read identically.
  const manualNetFor = useCallback(
    (date: string) => {
      const entries = manualByDate.get(date) ?? [];
      return entries.reduce((s, e) => {
        return e.kind === "expense" ? s - e.amount : s + e.amount;
      }, 0);
    },
    [manualByDate],
  );

  // Per-shift cash reconciliation (Selisih Kas). Channel-agnostic — shifts
  // hold mixed-channel cash sales — so it's only shown without a channel
  // filter, where the ledger numbers are also channel-aggregated.
  const showCashRecon = !channel;
  const { data: cashVariances, isLoading: cashReconLoading } = useQuery({
    queryKey: ["shift-cash-variance", effectiveDateRange.from, effectiveDateRange.to, branchId],
    queryFn: () =>
      getShiftCashVariance({
        data: {
          dateFrom: effectiveDateRange.from || undefined,
          dateTo: effectiveDateRange.to || undefined,
          branchId,
        },
      }),
    enabled: showCashRecon,
  });

  const cashRecon = useMemo(() => {
    const rows = cashVariances ?? [];
    const expected = rows.reduce((s, r) => s + r.expectedCash, 0);
    const actual = rows.reduce((s, r) => s + r.actualCash, 0);
    const mismatches = rows.filter((r) => r.variance !== 0);
    return {
      rows,
      shiftCount: rows.length,
      expected,
      actual,
      variance: actual - expected,
      mismatches,
      mismatchTotal: mismatches.reduce((s, r) => s + r.variance, 0),
    };
  }, [cashVariances]);

  // Filter broken stock by date range and branch
  const filteredBrokenStock = useMemo(() => {
    if (!brokenStockEntries) return [];
    return brokenStockEntries.filter((entry) => {
      const entryDate = new Date(entry.createdAt);
      const from = new Date(effectiveDateRange.from + "T00:00:00");
      const to = new Date(effectiveDateRange.to + "T23:59:59");
      const inDateRange = entryDate >= from && entryDate <= to;
      const inBranch = !branchId || entry.branchId === branchId;
      return inDateRange && inBranch;
    });
  }, [brokenStockEntries, effectiveDateRange, branchId]);

  const brokenStockTotal = useMemo(() => {
    return filteredBrokenStock.reduce((sum, e) => sum + (e.valuation ?? 0), 0);
  }, [filteredBrokenStock]);

  const createManualMutation = useMutation({
    mutationFn: createManualRevenue,
    onSuccess: () => {
      setModalOpen(false);
      toast.success("Revenue berhasil dicatat");
    },
    // Without this the failure is silent: call sites discard the rejected
    // promise with `void ...mutateAsync()`, so a refused action looked
    // exactly like an unresponsive control.
    onError: (error: Error) => {
      toast.error("Gagal membuat catatan", { description: error.message });
    },
  });

  const createChannelMutation = useMutation({
    mutationFn: createChannelRevenue,
    onSuccess: () => {
      setModalOpen(false);
      toast.success("Revenue berhasil dicatat");
    },
    // Without this the failure is silent: call sites discard the rejected
    // promise with `void ...mutateAsync()`, so a refused action looked
    // exactly like an unresponsive control.
    onError: (error: Error) => {
      toast.error("Gagal membuat channel", { description: error.message });
    },
  });

  const createExpenseMutation = useMutation({
    mutationFn: createManualExpense,
    onSuccess: () => {
      setExpenseModalOpen(false);
      toast.success("Pengeluaran berhasil dicatat");
    },
    onError: (err) => toast.error("Gagal mencatat pengeluaran", { description: err.message }),
  });

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    if (revenueType === "manual") {
      void createManualMutation.mutateAsync({
        data: {
          branchId: formText(fd, "branchId"),
          date: formText(fd, "date"),
          amount: Number(formText(fd, "amount")),
          notes: formText(fd, "notes") || undefined,
        },
      });
    } else {
      void createChannelMutation.mutateAsync({
        data: {
          branchId: formText(fd, "branchId"),
          date: formText(fd, "date"),
          channel: z
            .enum(["Gofood", "Grabfood", "ShopeeFood", "Dine-in", "TikTok", "Perlengkapan"])
            .parse(formText(fd, "channel")),
          amount: Number(formText(fd, "amount")),
          notes: formText(fd, "notes") || undefined,
        },
      });
    }
  };

  const totals = useMemo(() => {
    const rows = dailyRows ?? [];
    const pnl = summarizePnl(rows);
    const manualNet = rows.reduce((s, r) => s + manualNetFor(r.date), 0);
    return { ...pnl, manualNet };
  }, [dailyRows, manualNetFor]);

  usePageTitle("Keuangan", "Laporan P&L harian, mingguan, bulanan");

  return (
    <RoleGuard allowedRoles={["super_admin", "admin_pusat", "auditor"]}>
      {/* Top bar — one full-width primary action on phones; right-aligned row
          from sm. The wrapper collapses into the flex row at sm (sm:contents). */}
      <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end sm:gap-3">
        {canEdit && (
          <button
            type="button"
            onClick={() => {
              setFormDate("");
              setModalOpen(true);
            }}
            className="h-11 rounded-md bg-primary text-primary-foreground text-sm font-medium transition-colors hover:bg-primary/90 active:scale-[0.99] sm:h-9 sm:px-4"
          >
            Input Revenue
          </button>
        )}
        <div className="grid grid-cols-2 gap-2 sm:contents">
          {canEdit && (
            <button
              type="button"
              onClick={() => {
                setFormDate("");
                setExpenseModalOpen(true);
              }}
              className="h-11 rounded-md border text-sm font-medium transition-colors hover:bg-muted active:scale-[0.99] sm:h-9 sm:px-4"
            >
              Input Pengeluaran
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              // Navigate to the printable document instead of asking a server
              // function for its HTML: no RPC in the path means nothing to
              // turn into a "Failed to fetch" toast, and the window can be
              // reloaded if the connection blipped.
              openPrintDocument(
                financePrintUrl({
                  dateFrom: effectiveDateRange.from || undefined,
                  dateTo: effectiveDateRange.to || undefined,
                  branchId,
                  channel,
                }),
              );
            }}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-md border text-sm font-medium transition-colors hover:bg-muted active:scale-[0.99] sm:h-9 sm:px-4"
          >
            <Printer className="h-4 w-4" /> Cetak PDF
          </button>
        </div>
      </div>

      {/* Tabs — full-width split on phones (bigger touch targets), pill-sized
          from sm where there is room to sit left. */}
      <div className="mb-4 flex w-full gap-1 rounded-lg border bg-muted/30 p-1 sm:w-fit">
        <button
          type="button"
          onClick={() => setActiveTab("keuangan")}
          className={`h-10 flex-1 rounded-md text-sm font-medium transition-colors sm:h-9 sm:flex-none sm:px-4 ${
            activeTab === "keuangan"
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          Keuangan
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("barang-rusak")}
          className={`inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-md text-sm font-medium transition-colors sm:h-9 sm:flex-none sm:px-4 ${
            activeTab === "barang-rusak"
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <Package className="h-4 w-4" />
          Barang Rusak
        </button>
      </div>

      {/* Sub-tabs — Keuangan is four distinct analyses; showing all stacked
          made every number repeat somewhere else and nothing stand out. */}
      {activeTab === "keuangan" && (
        <div className="mb-4 flex w-full gap-1 overflow-x-auto rounded-lg border bg-muted/20 p-1 sm:w-fit">
          {(
            [
              ["ledger", "Ledger Harian"],
              ["channel", "Per Channel"],
              ["stok", "Stok Keluar"],
              ["kas", "Selisih Kas"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => setSubTab(value)}
              className={`h-10 flex-1 whitespace-nowrap rounded-md px-3 text-sm font-medium transition-colors sm:h-8 sm:flex-none ${
                subTab === value
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {/* Single filter row — stacked full-width controls on phones, inline from sm */}
      <div className="mb-4 flex flex-col gap-3 rounded-lg border p-3 sm:flex-row sm:flex-wrap sm:items-end sm:p-4">
        {/* Period segmented control */}
        <div className="flex w-full overflow-hidden rounded-md border sm:w-auto">
          {
            // SAFETY: the three literal periods are exactly the PeriodType
            // union values; the annotation only asserts that for .map().
            (["harian", "mingguan", "bulanan"] as PeriodType[]).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPeriodType(p)}
                className={`h-10 flex-1 text-sm font-medium transition-colors sm:h-9 sm:flex-none sm:px-4 ${
                  periodType === p
                    ? "bg-primary text-primary-foreground"
                    : "bg-background hover:bg-muted"
                }`}
              >
                {p === "harian" ? "Harian" : p === "mingguan" ? "Mingguan" : "Bulanan"}
              </button>
            ))
          }
        </div>

        {/* Contextual date picker */}
        {periodType === "bulanan" && (
          <div className="w-full space-y-1 sm:w-auto">
            <label className="text-xs text-muted-foreground">Bulan</label>
            <select
              value={selectedMonth}
              onChange={(e) => setSelectedMonth(e.target.value)}
              aria-label="Bulan"
              className="block h-10 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:w-auto sm:text-sm"
            >
              {months.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>
        )}
        {periodType === "mingguan" && (
          <div className="grid grid-cols-2 gap-3 sm:contents">
            <div className="w-full space-y-1 sm:w-auto">
              <label className="text-xs text-muted-foreground">Bulan</label>
              <select
                value={selectedMonth}
                onChange={(e) => {
                  setSelectedMonth(e.target.value);
                  setSelectedWeek(0);
                }}
                aria-label="Bulan"
                className="block h-10 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:w-auto sm:text-sm"
              >
                {months.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="w-full space-y-1 sm:w-auto">
              <label className="text-xs text-muted-foreground">Minggu</label>
              <select
                value={selectedWeek}
                onChange={(e) => setSelectedWeek(Number(e.target.value))}
                aria-label="Minggu"
                className="block h-10 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:w-auto sm:text-sm"
              >
                {weeks.map((w, i) => (
                  <option key={i} value={i}>
                    {w.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}
        {periodType === "harian" && (
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-end sm:gap-3">
            <div className="w-full space-y-1 sm:w-auto">
              <label className="text-xs text-muted-foreground">Dari</label>
              <DateInput
                value={harianDateFrom}
                onChange={(iso) => {
                  setHarianDateFrom(iso);
                  if (harianDateTo && iso > harianDateTo) {
                    setHarianDateTo(iso);
                  }
                }}
                max={harianDateTo || undefined}
                aria-label="Tanggal awal"
                calendarLabel="Buka kalender untuk tanggal awal"
                className="block h-10 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:w-auto sm:text-sm"
              />
            </div>
            <div className="w-full space-y-1 sm:w-auto">
              <label className="text-xs text-muted-foreground">Sampai</label>
              <DateInput
                value={harianDateTo}
                onChange={setHarianDateTo}
                min={harianDateFrom || undefined}
                aria-label="Tanggal akhir"
                calendarLabel="Buka kalender untuk tanggal akhir"
                className="block h-10 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:w-auto sm:text-sm"
              />
            </div>
          </div>
        )}

        {/* Branch */}
        <div className="w-full space-y-1 sm:w-auto">
          <label className="text-xs text-muted-foreground">Cabang</label>
          <select
            value={selectedBranchId}
            onChange={(e) => setSelectedBranchId(e.target.value)}
            aria-label="Cabang"
            className="block h-10 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:w-auto sm:text-sm"
          >
            <option value="">Semua Cabang</option>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </div>

        {/* Channel */}
        <div className="w-full space-y-1 sm:w-auto">
          <label className="text-xs text-muted-foreground">Channel</label>
          <select
            value={selectedChannel}
            onChange={(e) => setSelectedChannel(e.target.value)}
            aria-label="Channel"
            className="block h-10 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:w-auto sm:text-sm"
          >
            {CHANNELS.map((c) => (
              <option key={c.label} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Ledger - Keuangan tab, sub-tab Ledger Harian. Cards own everything
          below lg: from md (768px) the fixed 16rem sidebar leaves only ~460px
          of content width, less than the table's natural width, so the table
          would scroll horizontally. */}
      {activeTab === "keuangan" && subTab === "ledger" && (
        <>
          <div className="space-y-2.5 lg:hidden">
            {dailyRows && dailyRows.length > 0 ? (
              <>
                {dailyRows.map((row) => {
                  const isOpen = expandedDay === row.date;
                  return (
                    <div
                      key={row.date}
                      className={`overflow-hidden rounded-xl border bg-card shadow-xs ${
                        isOpen ? "border-foreground/20" : ""
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setExpandedDay(isOpen ? null : row.date)}
                        aria-expanded={isOpen}
                        className="flex w-full items-center justify-between gap-3 p-3.5 text-left transition-colors active:bg-muted/40"
                      >
                        <span className="min-w-0">
                          <span className="block text-sm font-semibold">
                            {new Date(row.date + "T00:00:00").toLocaleDateString("id-ID", {
                              weekday: "long",
                              day: "numeric",
                              month: "short",
                            })}
                          </span>
                          <span className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                            Rincian omzet per channel
                            <ChevronRight
                              className={`h-3.5 w-3.5 transition-transform ${isOpen ? "rotate-90" : ""}`}
                            />
                          </span>
                        </span>
                        <span className="shrink-0 text-right">
                          <span className="block text-xs text-muted-foreground">Gross Profit</span>
                          <span
                            className={`block text-sm font-semibold tabular-nums ${
                              row.grossProfit >= 0 ? "text-emerald-600" : "text-destructive"
                            }`}
                          >
                            {formatRp(row.grossProfit)}
                          </span>
                        </span>
                      </button>
                      <div className="grid grid-cols-2 gap-3 border-t px-3.5 py-3">
                        <div>
                          <div className="text-xs text-muted-foreground">HPP</div>
                          <button
                            type="button"
                            onClick={() =>
                              setHppDetail({ date: row.date, channel: selectedChannel })
                            }
                            className="text-sm font-medium tabular-nums underline decoration-dotted decoration-muted-foreground/60 underline-offset-2 transition-colors hover:text-primary"
                            title="Lihat rincian HPP per bahan"
                          >
                            {formatRp(row.hpp)}
                          </button>
                        </div>
                        <div className="text-right">
                          <div className="text-xs text-muted-foreground">Margin (total)</div>
                          <div
                            className={`text-sm font-medium tabular-nums ${marginClass(row.margin)}`}
                          >
                            {formatMargin(row.margin)}
                          </div>
                        </div>
                        <div className="col-span-2">
                          <div className="mb-1 text-xs text-muted-foreground">Omzet</div>
                          <div
                            className="text-sm font-semibold tabular-nums"
                            title="Payout per channel; net POS untuk channel tanpa input"
                          >
                            {formatRp(row.omzet)}
                          </div>
                        </div>
                        <div className="col-span-2">
                          <div className="mb-1 text-xs text-muted-foreground">Manual (memo)</div>
                          <div
                            className={`text-sm font-semibold tabular-nums ${
                              manualNetFor(row.date) >= 0 ? "text-emerald-600" : "text-destructive"
                            }`}
                          >
                            {manualNetFor(row.date) > 0 ? "+" : ""}
                            {formatRp(manualNetFor(row.date))}
                          </div>
                        </div>
                      </div>
                      {isOpen && (
                        <div className="border-t bg-muted/30 px-3.5 py-3 space-y-4">
                          <ChannelDayTable
                            day={row}
                            branchId={branchId}
                            channelFiltered={!!channel}
                            onShowHpp={(ch) => setHppDetail({ date: row.date, channel: ch })}
                          />
                          <OmzetBreakdownContent
                            branchId={selectedBranchId}
                            date={row.date}
                            channel={selectedChannel}
                          />
                          <ManualBreakdownContent entries={manualByDate.get(row.date) ?? []} />
                          <div>
                            <HppBreakdownContent
                              branchId={selectedBranchId}
                              date={row.date}
                              channel={selectedChannel}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
                {/* Totals — mirrors the desktop table footer */}
                <div className="rounded-xl border bg-muted/40 p-3.5">
                  <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Total
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-3">
                    <div>
                      <div className="text-xs text-muted-foreground">HPP</div>
                      <div className="text-sm font-semibold tabular-nums">
                        {formatRp(totals.hpp)}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-xs text-muted-foreground">Gross Profit</div>
                      <div className="text-sm font-semibold tabular-nums">
                        {formatRp(totals.grossProfit)}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">Omzet</div>
                      <div className="text-sm font-semibold tabular-nums">
                        {formatRp(totals.omzet)}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-xs text-muted-foreground">Margin (total)</div>
                      <div className="text-sm font-semibold tabular-nums">
                        {formatMargin(totals.margin)}
                      </div>
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <div className="rounded-xl border border-dashed bg-muted/20 p-8 text-center">
                <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-muted">
                  <CalendarDays className="h-5 w-5 text-muted-foreground" />
                </div>
                <p className="mt-3 text-sm font-medium">Tidak ada data untuk periode ini</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Ubah periode atau cabang untuk melihat ledger harian.
                </p>
              </div>
            )}
          </div>

          {/* Desktop table */}
          <div className="hidden lg:block rounded-lg border overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/50">
                    <th className="text-left py-2.5 px-3 font-medium w-10"></th>
                    <th className="text-left py-2.5 px-3 font-medium">Tanggal</th>
                    <th className="text-right py-2.5 px-3 font-medium w-36">HPP</th>
                    <th
                      className="text-right py-2.5 px-3 font-medium w-36"
                      title="Entri manual: revenue (termasuk payout channel) − pengeluaran. Memo, tidak ditambahkan ke Omzet."
                    >
                      Manual
                    </th>
                    <th className="text-right py-2.5 px-3 font-medium w-44">Omzet</th>
                    <th className="text-right py-2.5 px-3 font-medium w-36">Gross Profit</th>
                    <th className="text-right py-2.5 px-3 font-medium w-20">Margin</th>
                  </tr>
                </thead>
                <tbody>
                  {dailyRows && dailyRows.length > 0 ? (
                    dailyRows.map((row) => {
                      const isOpen = expandedDay === row.date;
                      return (
                        <Fragment key={row.date}>
                          <tr
                            className={`border-b ${isOpen ? "bg-muted/20" : "hover:bg-muted/40"} transition-colors`}
                          >
                            <td className="py-2 px-3">
                              <button
                                type="button"
                                onClick={() => setExpandedDay(isOpen ? null : row.date)}
                                className="h-7 w-7 rounded flex items-center justify-center hover:bg-muted transition-colors"
                                title="Lihat rincian omzet per channel"
                              >
                                <ChevronRight
                                  className={`h-4 w-4 transition-transform ${isOpen ? "rotate-90" : ""}`}
                                />
                              </button>
                            </td>
                            <td className="py-2 px-3">
                              {new Date(row.date + "T00:00:00").toLocaleDateString("id-ID", {
                                weekday: "short",
                                day: "numeric",
                                month: "short",
                              })}
                            </td>
                            <td className="py-2 px-3 text-right tabular-nums">
                              <button
                                type="button"
                                onClick={() =>
                                  setHppDetail({ date: row.date, channel: selectedChannel })
                                }
                                className="rounded underline decoration-dotted decoration-muted-foreground/60 underline-offset-2 transition-colors hover:text-primary hover:decoration-primary"
                                title="Lihat rincian HPP per bahan"
                              >
                                {formatRp(row.hpp)}
                              </button>
                            </td>
                            <td
                              className={`py-2 px-3 text-right tabular-nums font-medium ${
                                manualNetFor(row.date) >= 0
                                  ? "text-emerald-600"
                                  : "text-destructive"
                              }`}
                            >
                              {manualNetFor(row.date) > 0 ? "+" : ""}
                              {formatRp(manualNetFor(row.date))}
                            </td>
                            <td
                              className="py-2 px-3 text-right tabular-nums font-medium"
                              title="Payout per channel; net POS untuk channel tanpa input"
                            >
                              {formatRp(row.omzet)}
                            </td>
                            <td
                              className={`py-2 px-3 text-right tabular-nums font-medium ${row.grossProfit >= 0 ? "text-emerald-600" : "text-destructive"}`}
                            >
                              {formatRp(row.grossProfit)}
                            </td>
                            <td
                              className={`py-2 px-3 text-right tabular-nums ${marginClass(row.margin)}`}
                            >
                              {formatMargin(row.margin)}
                            </td>
                          </tr>
                          {isOpen && (
                            <>
                              <ChannelDayRow
                                day={row}
                                branchId={branchId}
                                channelFiltered={!!channel}
                                onShowHpp={(ch) => setHppDetail({ date: row.date, channel: ch })}
                              />
                              <OmzetBreakdownRow
                                branchId={selectedBranchId}
                                date={row.date}
                                channel={selectedChannel}
                              />
                              <ManualBreakdownRow entries={manualByDate.get(row.date) ?? []} />
                              <HppBreakdownRow
                                branchId={selectedBranchId}
                                date={row.date}
                                channel={selectedChannel}
                              />
                            </>
                          )}
                        </Fragment>
                      );
                    })
                  ) : (
                    <tr>
                      <td colSpan={7} className="py-10 text-center text-muted-foreground">
                        Tidak ada data untuk periode ini
                      </td>
                    </tr>
                  )}
                </tbody>
                {dailyRows && dailyRows.length > 0 && (
                  <tfoot>
                    <tr className="border-t-2 font-semibold bg-muted/40">
                      <td className="py-2.5 px-3"></td>
                      <td className="py-2.5 px-3">TOTAL</td>
                      <td className="py-2.5 px-3 text-right tabular-nums">
                        {formatRp(totals.hpp)}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right tabular-nums ${
                          totals.manualNet >= 0 ? "text-emerald-600" : "text-destructive"
                        }`}
                      >
                        {totals.manualNet > 0 ? "+" : ""}
                        {formatRp(totals.manualNet)}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums">
                        {formatRp(totals.omzet)}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums">
                        {formatRp(totals.grossProfit)}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right tabular-nums ${marginClass(totals.margin)}`}
                      >
                        {formatMargin(totals.margin)}
                      </td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>

          <p className="mt-2 text-xs text-muted-foreground">
            Omzet = payout yang diinput per channel (Input Revenue). Bila belum ada input, dipakai
            net penjualan POS. Klik tanggal untuk HPP, omzet, dan margin per channel; margin pada
            baris total adalah gabungan seluruh channel, bukan margin satu channel.
          </p>
        </>
      )}

      {/* Breakdown per Channel — sub-tab Per Channel */}
      {activeTab === "keuangan" && subTab === "channel" && (
        <ChannelPnlSection
          rows={channelPnl ?? []}
          branchId={branchId}
          onShowHpp={(date, channel) => setHppDetail({ date, channel })}
        />
      )}

      {/* Rincian Stok Keluar — sub-tab Stok Keluar */}
      {activeTab === "keuangan" && subTab === "stok" && (
        <IngredientUsageSection
          rows={ingredientUsage}
          isLoading={usageLoading}
          expanded={usageExpanded}
          onToggle={() => setUsageExpanded((v) => !v)}
        />
      )}

      {/* Selisih Kas — sub-tab Selisih Kas (channel-agnostic, see showCashRecon) */}
      {activeTab === "keuangan" && subTab === "kas" && showCashRecon && (
        <div className="mt-6 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold tracking-tight">Selisih Kas</h2>
            <span className="text-xs text-muted-foreground">
              {cashRecon.shiftCount} shift ditutup dalam periode ini
            </span>
          </div>

          {cashReconLoading ? (
            /* Without this the empty state flashes while the query is in flight,
               which reads as "no shifts closed" rather than "still loading". */
            <div className="space-y-2.5">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="animate-pulse rounded-xl border bg-card p-3.5"
                  style={{ animationDelay: `${i * 120}ms` }}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="h-3.5 w-28 rounded bg-muted" />
                      <div className="mt-2 h-3 w-20 rounded bg-muted" />
                    </div>
                    <div className="h-5 w-20 rounded bg-muted" />
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-3 border-t pt-3">
                    <div className="h-3 w-16 rounded bg-muted" />
                    <div className="h-3 w-16 rounded bg-muted" />
                  </div>
                </div>
              ))}
            </div>
          ) : cashRecon.shiftCount === 0 ? (
            <div className="rounded-xl border border-dashed bg-muted/20 p-8 text-center">
              <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-muted">
                <Wallet className="h-5 w-5 text-muted-foreground" />
              </div>
              <p className="mt-3 text-sm font-medium">Belum ada data rekonsiliasi kas</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Shift yang ditutup dengan hitungan kas akan muncul di sini.
              </p>
            </div>
          ) : (
            <>
              {/* Summary strip */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <div className="rounded-lg border bg-card p-3">
                  <div className="text-xs text-muted-foreground">Perkiraan Kas</div>
                  <div className="text-base font-semibold tabular-nums sm:text-lg">
                    {formatRp(cashRecon.expected)}
                  </div>
                </div>
                <div className="rounded-lg border bg-card p-3">
                  <div className="text-xs text-muted-foreground">Kas Fisik Dihitung</div>
                  <div className="text-base font-semibold tabular-nums sm:text-lg">
                    {formatRp(cashRecon.actual)}
                  </div>
                </div>
                <div className="rounded-lg border bg-card p-3">
                  <div className="text-xs text-muted-foreground">Total Selisih</div>
                  <div
                    className={`text-base font-semibold tabular-nums sm:text-lg ${
                      cashRecon.variance === 0
                        ? "text-emerald-600"
                        : cashRecon.variance > 0
                          ? "text-amber-600"
                          : "text-destructive"
                    }`}
                  >
                    {cashRecon.variance > 0 ? "+" : ""}
                    {formatRp(cashRecon.variance)}
                  </div>
                </div>
                <div className="rounded-lg border bg-card p-3">
                  <div className="text-xs text-muted-foreground">Shift Tidak Cocok</div>
                  <div
                    className={`text-base font-semibold tabular-nums sm:text-lg ${
                      cashRecon.mismatches.length === 0 ? "text-emerald-600" : "text-destructive"
                    }`}
                  >
                    {cashRecon.mismatches.length}
                    {cashRecon.mismatches.length > 0 && (
                      <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                        ({cashRecon.mismatchTotal > 0 ? "+" : ""}
                        {formatRp(cashRecon.mismatchTotal)})
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Per-shift rows — expandable to show each cash movement.
                  Cards below xl (not lg, unlike the other tables): eight columns
                  of Rupiah need ~950px, which the 720px content column at
                  1024px cannot hold, so a table there would scroll sideways. */}
              <div className="space-y-2.5 xl:hidden">
                {cashRecon.rows.map((r) => {
                  const isOpen = expandedCashShift === r.shiftId;
                  const mutation = r.cashSales + r.cashAdjustments;
                  return (
                    <div
                      key={r.shiftId}
                      className={`overflow-hidden rounded-xl border bg-card shadow-xs ${
                        r.variance !== 0 ? "border-destructive/30" : ""
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setExpandedCashShift(isOpen ? null : r.shiftId)}
                        aria-expanded={isOpen}
                        className="flex w-full items-center justify-between gap-3 p-3.5 text-left transition-colors active:bg-muted/40"
                      >
                        <span className="min-w-0">
                          <span className="block text-sm font-semibold tabular-nums">
                            {r.closedAt
                              ? new Date(r.closedAt).toLocaleString("id-ID", {
                                  timeZone: "Asia/Jakarta",
                                  day: "2-digit",
                                  month: "short",
                                  hour: "2-digit",
                                  minute: "2-digit",
                                })
                              : "-"}
                          </span>
                          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                            {r.branchName ?? "-"}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-2.5">
                          <span className="text-right">
                            <span className="block text-xs text-muted-foreground">Selisih</span>
                            <VarianceBadge variance={r.variance} />
                          </span>
                          <ChevronRight
                            className={`h-4 w-4 text-muted-foreground transition-transform ${
                              isOpen ? "rotate-90" : ""
                            }`}
                          />
                        </span>
                      </button>
                      <div className="grid grid-cols-2 gap-3 border-t px-3.5 py-3">
                        <div>
                          <div className="text-xs text-muted-foreground">Kas Awal</div>
                          <div className="text-sm font-medium tabular-nums">
                            {formatRp(r.cashFloat)}
                          </div>
                        </div>
                        <div className="text-right">
                          <div className="text-xs text-muted-foreground">Mutasi Kas</div>
                          <div className="text-sm font-medium tabular-nums">
                            {mutation > 0 ? "+" : ""}
                            {formatRp(mutation)}
                          </div>
                        </div>
                        <div>
                          <div className="text-xs text-muted-foreground">Perkiraan</div>
                          <div className="text-sm font-medium tabular-nums">
                            {formatRp(r.expectedCash)}
                          </div>
                        </div>
                        <div className="text-right">
                          <div className="text-xs leading-tight text-muted-foreground">
                            Kas Akhir
                          </div>
                          <div className="text-sm font-medium tabular-nums">
                            {formatRp(r.actualCash)}
                          </div>
                        </div>
                      </div>
                      {isOpen && (
                        <div className="border-t bg-muted/30 px-3.5 py-3">
                          <ShiftCashDetail
                            shiftId={r.shiftId}
                            cashFloat={r.cashFloat}
                            expectedCash={r.expectedCash}
                            actualCash={r.actualCash}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Desktop table */}
              <div className="hidden xl:block rounded-lg border overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b bg-muted/50">
                        <th className="text-left py-2.5 px-3 font-medium w-10"></th>
                        <th className="text-left py-2.5 px-3 font-medium">Ditutup</th>
                        <th className="text-left py-2.5 px-3 font-medium">Cabang</th>
                        <th className="text-right py-2.5 px-3 font-medium w-32">Kas Awal</th>
                        <th className="text-right py-2.5 px-3 font-medium w-36">Mutasi Kas</th>
                        <th className="text-right py-2.5 px-3 font-medium w-36">Perkiraan</th>
                        <th className="text-right py-2.5 px-3 font-medium w-36">Kas Akhir</th>
                        <th className="text-right py-2.5 px-3 font-medium w-32">Selisih</th>
                      </tr>
                    </thead>
                    <tbody>
                      {cashRecon.rows.map((r) => {
                        const isOpen = expandedCashShift === r.shiftId;
                        return (
                          <Fragment key={r.shiftId}>
                            <tr
                              className={`border-b ${r.variance !== 0 ? "bg-destructive/[0.04]" : ""} hover:bg-muted/40 transition-colors`}
                            >
                              <td className="py-2.5 px-3">
                                <button
                                  type="button"
                                  onClick={() => setExpandedCashShift(isOpen ? null : r.shiftId)}
                                  className="h-7 w-7 rounded flex items-center justify-center hover:bg-muted transition-colors"
                                  title="Lihat rincian transaksi kas"
                                >
                                  <ChevronRight
                                    className={`h-4 w-4 transition-transform ${isOpen ? "rotate-90" : ""}`}
                                  />
                                </button>
                              </td>
                              <td className="py-2.5 px-3 tabular-nums whitespace-nowrap">
                                {r.closedAt
                                  ? new Date(r.closedAt).toLocaleString("id-ID", {
                                      timeZone: "Asia/Jakarta",
                                      day: "2-digit",
                                      month: "short",
                                      hour: "2-digit",
                                      minute: "2-digit",
                                    })
                                  : "-"}
                              </td>
                              <td className="py-2.5 px-3">{r.branchName ?? "-"}</td>
                              <td className="py-2.5 px-3 text-right tabular-nums">
                                {formatRp(r.cashFloat)}
                              </td>
                              <td className="py-2.5 px-3 text-right tabular-nums">
                                {/* Mutasi Kas = sales (always in) + adjustments
                                    (±). Expansion shows each movement. */}
                                {r.cashSales + r.cashAdjustments > 0 ? "+" : ""}
                                {formatRp(r.cashSales + r.cashAdjustments)}
                              </td>
                              <td className="py-2.5 px-3 text-right tabular-nums">
                                {formatRp(r.expectedCash)}
                              </td>
                              <td className="py-2.5 px-3 text-right tabular-nums">
                                {formatRp(r.actualCash)}
                              </td>
                              <td className="py-2.5 px-3 text-right tabular-nums">
                                <VarianceBadge variance={r.variance} />
                              </td>
                            </tr>
                            {isOpen && (
                              <CashDetailRow
                                shiftId={r.shiftId}
                                cashFloat={r.cashFloat}
                                expectedCash={r.expectedCash}
                                actualCash={r.actualCash}
                              />
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* Barang Rusak tab */}
      {activeTab === "barang-rusak" && (
        <div className="space-y-4">
          {/* Summary */}
          <div className="rounded-lg border bg-card p-4">
            <div className="text-sm text-muted-foreground">Total Kerugian</div>
            <div className="text-2xl font-semibold tabular-nums">{formatRp(brokenStockTotal)}</div>
          </div>

          {/* Mobile cards — own everything below lg, same as the other tabs */}
          <div className="space-y-2.5 lg:hidden">
            {brokenStockLoading ? (
              [0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="animate-pulse rounded-xl border bg-card p-3.5"
                  style={{ animationDelay: `${i * 120}ms` }}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="h-3.5 w-32 rounded bg-muted" />
                      <div className="mt-2 h-3 w-24 rounded bg-muted" />
                    </div>
                    <div className="h-3.5 w-20 rounded bg-muted" />
                  </div>
                  <div className="mt-3 h-3 w-2/3 rounded bg-muted" />
                </div>
              ))
            ) : filteredBrokenStock.length > 0 ? (
              filteredBrokenStock.map((entry) => (
                <div key={entry.id} className="rounded-xl border bg-card p-3.5 shadow-xs">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold">{entry.ingredientName}</div>
                      <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                        {new Date(entry.createdAt).toLocaleDateString("id-ID", {
                          timeZone: "Asia/Jakarta",
                          day: "numeric",
                          month: "short",
                          year: "numeric",
                        })}
                      </div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className="text-xs text-muted-foreground">Nilai</div>
                      <div className="text-sm font-semibold tabular-nums">
                        {formatRp(entry.valuation ?? 0)}
                      </div>
                    </div>
                  </div>
                  <div className="mt-2.5 flex items-center gap-2 border-t pt-2.5 text-xs">
                    <span className="inline-flex items-center rounded-md border px-2 py-0.5 font-medium tabular-nums">
                      Qty {entry.quantity}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">
                      {entry.notes ?? "-"}
                    </span>
                  </div>
                </div>
              ))
            ) : (
              <div className="rounded-xl border border-dashed bg-muted/20 p-8 text-center">
                <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-muted">
                  <PackageX className="h-5 w-5 text-muted-foreground" />
                </div>
                <p className="mt-3 text-sm font-medium">Tidak ada data barang rusak</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Catatan bahan rusak dari gudang akan muncul di sini.
                </p>
              </div>
            )}
          </div>

          {/* Desktop table */}
          <div className="hidden lg:block rounded-lg border overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/50">
                    <th className="text-left py-2.5 px-3 font-medium">Tanggal</th>
                    <th className="text-left py-2.5 px-3 font-medium">Bahan</th>
                    <th className="text-right py-2.5 px-3 font-medium w-24">Qty</th>
                    <th className="text-right py-2.5 px-3 font-medium w-32">Nilai</th>
                    <th className="text-left py-2.5 px-3 font-medium">Keterangan</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredBrokenStock.length > 0 ? (
                    filteredBrokenStock.map((entry) => (
                      <tr key={entry.id} className="border-b hover:bg-muted/40 transition-colors">
                        <td className="py-2.5 px-3">
                          {new Date(entry.createdAt).toLocaleDateString("id-ID", {
                            timeZone: "Asia/Jakarta",
                            day: "numeric",
                            month: "short",
                            year: "numeric",
                          })}
                        </td>
                        <td className="py-2.5 px-3">{entry.ingredientName}</td>
                        <td className="py-2.5 px-3 text-right font-medium tabular-nums">
                          {entry.quantity}
                        </td>
                        <td className="py-2.5 px-3 text-right tabular-nums">
                          {formatRp(entry.valuation ?? 0)}
                        </td>
                        <td className="py-2.5 px-3 text-muted-foreground">{entry.notes ?? "-"}</td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={5} className="py-10 text-center text-muted-foreground">
                        Tidak ada data barang rusak untuk periode ini
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* HPP drill-down modal — opened by any HPP number in the ledger. */}
      <HppDetailModal
        open={hppDetail !== null}
        onClose={() => setHppDetail(null)}
        branchId={selectedBranchId}
        date={hppDetail?.date ?? ""}
        channel={hppDetail?.channel ?? ""}
      />

      {/* Revenue Modal */}
      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title="Input Revenue" size="lg">
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setRevenueType("manual")}
              className={`h-11 flex-1 rounded-md text-sm sm:h-9 sm:flex-none sm:px-4 ${revenueType === "manual" ? "bg-primary text-primary-foreground" : "border"}`}
            >
              Manual Revenue
            </button>
            <button
              type="button"
              onClick={() => setRevenueType("channel")}
              className={`h-11 flex-1 rounded-md text-sm sm:h-9 sm:flex-none sm:px-4 ${revenueType === "channel" ? "bg-primary text-primary-foreground" : "border"}`}
            >
              Per Channel
            </button>
          </div>
          <div className="grid gap-4 sm:grid-cols-2 md:grid-cols-3">
            <div className="space-y-2">
              <label className="text-sm font-medium">Cabang</label>
              <select
                name="branchId"
                required
                className="h-11 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:text-sm"
              >
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">Tanggal</label>
              <DateInput
                name="date"
                value={formDate}
                onChange={setFormDate}
                required
                calendarLabel="Buka kalender untuk tanggal"
                className="h-11 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:text-sm"
              />
            </div>
          </div>
          {revenueType === "channel" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Channel</label>
              <select
                name="channel"
                required
                className="h-11 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:text-sm"
              >
                <option value="Gofood">Gofood</option>
                <option value="Grabfood">Grabfood</option>
                <option value="ShopeeFood">ShopeeFood</option>
                <option value="Dine-in">Cash</option>
                <option value="TikTok">TikTok</option>
                <option value="Perlengkapan">Perlengkapan</option>
              </select>
            </div>
          )}
          <div className="space-y-2">
            <label className="text-sm font-medium">Jumlah (Rp)</label>
            <MoneyInput
              name="amount"
              required
              className="h-11 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:text-sm"
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">Catatan</label>
            <textarea
              name="notes"
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-base min-h-[60px] resize-none sm:text-sm"
            />
          </div>
          <div className="grid grid-cols-2 gap-2 pt-2 sm:flex sm:justify-end">
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="h-11 rounded-md border text-sm sm:h-9 sm:px-4"
            >
              Batal
            </button>
            <button
              type="submit"
              className="h-11 rounded-md bg-primary text-primary-foreground text-sm active:scale-[0.99] sm:h-9 sm:px-4"
            >
              Simpan
            </button>
          </div>
        </form>
      </Modal>

      {/* Expense Modal */}
      <Modal
        open={expenseModalOpen}
        onClose={() => setExpenseModalOpen(false)}
        title="Input Pengeluaran Operasional"
        size="lg"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const fd = new FormData(e.currentTarget);
            void createExpenseMutation.mutateAsync({
              data: {
                branchId: formText(fd, "branchId"),
                date: formText(fd, "date"),
                category: formText(fd, "category"),
                amount: Number(formText(fd, "amount")),
                notes: formText(fd, "notes") || undefined,
              },
            });
          }}
          className="space-y-4"
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <label className="text-sm font-medium">Cabang</label>
              <select
                name="branchId"
                required
                className="h-11 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:text-sm"
              >
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">Tanggal</label>
              <DateInput
                name="date"
                value={formDate}
                onChange={setFormDate}
                required
                calendarLabel="Buka kalender untuk tanggal"
                className="h-11 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:text-sm"
              />
            </div>
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">Kategori</label>
            <select
              name="category"
              required
              className="h-11 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:text-sm"
            >
              <option value="Gaji">Gaji</option>
              <option value="ListrikAir">Listrik & Air</option>
              <option value="Wifi">Wifi</option>
              <option value="Sewa">Sewa / Service Charge</option>
              <option value="Operasional">Operasional</option>
            </select>
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">Jumlah (Rp)</label>
            <MoneyInput
              name="amount"
              required
              className="h-11 w-full rounded-md border border-input bg-background px-3 text-base sm:h-9 sm:text-sm"
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">Catatan</label>
            <textarea
              name="notes"
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-base min-h-[60px] resize-none sm:text-sm"
            />
          </div>
          <div className="grid grid-cols-2 gap-2 pt-2 sm:flex sm:justify-end">
            <button
              type="button"
              onClick={() => setExpenseModalOpen(false)}
              className="h-11 rounded-md border text-sm sm:h-9 sm:px-4"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={createExpenseMutation.isPending}
              className="h-11 rounded-md bg-primary text-primary-foreground text-sm active:scale-[0.99] disabled:opacity-50 sm:h-9 sm:px-4"
            >
              {createExpenseMutation.isPending ? "Menyimpan..." : "Simpan"}
            </button>
          </div>
        </form>
      </Modal>
    </RoleGuard>
  );
}
