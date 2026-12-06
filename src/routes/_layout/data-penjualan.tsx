import { createFileRoute } from "@tanstack/react-router";
import { useState, useMemo, useCallback } from "react";
import HistoryDateFilter, { isoDateDaysAgo } from "#/components/pos/HistoryDateFilter";
import { useTableUrlState } from "#/hooks/useTableUrlState";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ORDER_CHANNEL_VALUES } from "#/db/schema";
import { lookupLabel } from "#/lib/label-lookup";
import { channelLabel } from "#/lib/order-channels";
import { toast } from "sonner";
import {
  Trash2,
  Pencil,
  Plus,
  ChevronDown,
  ChevronRight,
  Search,
  CalendarDays,
  Store,
  BadgeCheck,
  SlidersHorizontal,
} from "lucide-react";
import RoleGuard from "#/components/RoleGuard";
import Modal from "#/components/ui/Modal";
import ModifierModal from "#/components/pos/ModifierModal";
import type { CartModifier } from "#/lib/pos-types";
import { usePageTitle } from "#/hooks/usePageTitle";
import { useAuth } from "#/lib/auth-context";
import { getBranches } from "#/lib/server/branches";
import { getRecipesWithHpp } from "#/lib/server/finance";
import MoneyInput from "#/components/MoneyInput";
import DateInput from "#/components/DateInput";
import {
  getSalesData,
  getSalesOrderDetail,
  getSalesSummary,
  getSalesRecipeModifiers,
  createSalesOrder,
  updateSalesOrder,
  deleteSalesOrder,
  toggleSalesOrderVerified,
} from "#/lib/server/sales-data";
import { formatRp, toDateInputValue } from "#/lib/utils";
import { appliedModifierLines, shortOrderId } from "#/lib/pos-utils";

export const Route = createFileRoute("/_layout/data-penjualan")({
  component: DataPenjualanPage,
  loader: async () => {
    const branches = await getBranches({ data: {} });
    return { branches };
  },
});

const CHANNELS = [
  { value: "all", label: "Semua Channel" },
  { value: "Dine-in", label: "Cash" },
  { value: "Gofood", label: "Gojek (Gofood)" },
  { value: "Grabfood", label: "Grab (Grabfood)" },
  { value: "ShopeeFood", label: "Shopee (ShopeeFood)" },
  { value: "TikTok", label: "TikTok" },
  { value: "Perlengkapan", label: "Perlengkapan" },
];

const CHANNEL_COLORS = {
  "Dine-in": "bg-blue-100 text-blue-700",
  Gofood: "bg-green-100 text-green-700",
  Grabfood: "bg-orange-100 text-orange-700",
  ShopeeFood: "bg-red-100 text-red-700",
  TikTok: "bg-gray-100 text-gray-700",
  Perlengkapan: "bg-purple-100 text-purple-700",
} satisfies Record<string, string>;

function DataPenjualanPage() {
  const { branches } = Route.useLoaderData();
  usePageTitle("Data Penjualan", "Kelola data penjualan semua channel");

  const { user } = useAuth();
  // Auditors hold read grants only. Their write entry points are hidden here and
  // refused by the server, so the two can never disagree about "read-only".
  const canEdit = user?.role === "super_admin" || user?.role === "admin_pusat";
  const queryClient = useQueryClient();

  // URL-persisted filters (date range/branch/channel/search) + page so the
  // exact list view survives reload and back-navigation. Defaults: trailing 7
  // days (same as /order-history), all branches, all channels. Like
  // /order-history, the range is a free-form date filter (with 7/30-hari
  // presets) instead of a month picker.
  const {
    page,
    setPage,
    filters: {
      dateFrom: dateFromFilter,
      dateTo: dateToFilter,
      branchId: branchIdFilter,
      channel,
      verified: verifiedFilter,
      q,
    },
    setFilter,
  } = useTableUrlState<{
    dateFrom?: string;
    dateTo?: string;
    branchId?: string;
    channel?: string;
    verified?: string;
    q?: string;
  }>(["dateFrom", "dateTo", "branchId", "channel", "verified", "q"]);
  // Default to the trailing week when the URL has no explicit range. The flag
  // disables the fallback after the user picks "Semua" (which clears both URL
  // keys), so unbounded stays unbounded instead of snapping back to 7 days.
  const [rangeTouched, setRangeTouched] = useState(false);
  const dateFrom = dateFromFilter ?? (rangeTouched ? "" : isoDateDaysAgo(6));
  const dateTo = dateToFilter ?? "";
  const selectedBranchId = branchIdFilter ?? "";
  const selectedChannel = channel ?? "all";
  const selectedVerified = verifiedFilter ?? "all";
  const searchQuery = q ?? "";
  const limit = 50;

  // Modal state
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [editingOrder, setEditingOrder] = useState<any>(null);
  const [deletingOrder, setDeletingOrder] = useState<any>(null);

  const branchId = selectedBranchId || undefined;

  // Fetch data
  const { data: salesData, isLoading } = useQuery({
    queryKey: ["sales-data", branchId, selectedChannel, selectedVerified, dateFrom, dateTo, page],
    queryFn: () =>
      getSalesData({
        data: {
          branchId,
          channel: selectedChannel,
          verified: selectedVerified,
          dateFrom,
          dateTo,
          page,
          limit,
        },
      }),
  });

  const { data: summary } = useQuery({
    queryKey: ["sales-summary", branchId, dateFrom, dateTo],
    queryFn: () => getSalesSummary({ data: { branchId, dateFrom, dateTo } }),
  });

  const { data: recipes } = useQuery({
    queryKey: ["recipes-hpp"],
    queryFn: () => getRecipesWithHpp({ data: {} }),
    // The recipe list feeds the add/edit form (and carries HPP); a read-only
    // auditor never opens it, so it is not fetched — and the server would
    // refuse it anyway.
    enabled: canEdit,
  });

  // Filter by search
  const filteredOrders = useMemo(() => {
    if (!salesData?.orders) return [];
    if (!searchQuery) return salesData.orders;
    const q = searchQuery.toLowerCase();
    return salesData.orders.filter(
      (o) =>
        o.orderCode?.toLowerCase().includes(q) ||
        o.customerName?.toLowerCase().includes(q) ||
        o.notes?.toLowerCase().includes(q),
    );
  }, [salesData, searchQuery]);

  // Delete mutation
  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteSalesOrder({ data: { id } }),
    onSuccess: () => {
      toast.success("Pesanan berhasil dihapus");
      setDeleteModalOpen(false);
      setDeletingOrder(null);
      void queryClient.invalidateQueries({ queryKey: ["sales-data"] });
      void queryClient.invalidateQueries({ queryKey: ["sales-summary"] });
    },
    onError: (err: Error) => {
      toast.error("Gagal menghapus", { description: err.message });
    },
  });

  // Verified-flag toggle ("sudah diperiksa") — informational only.
  const verifyMutation = useMutation({
    mutationFn: ({ id, verified }: { id: string; verified: boolean }) =>
      toggleSalesOrderVerified({ data: { id, verified } }),
    onSuccess: (res) => {
      toast.success(res.verified ? "Ditandai sudah diperiksa" : "Tanda diperiksa dilepas");
      void queryClient.invalidateQueries({ queryKey: ["sales-data"] });
    },
    onError: (err: Error) => {
      toast.error("Gagal mengubah tanda", { description: err.message });
    },
  });

  const handleDelete = useCallback(() => {
    if (deletingOrder) {
      deleteMutation.mutate(deletingOrder.id);
    }
  }, [deletingOrder, deleteMutation]);

  return (
    <RoleGuard allowedRoles={["super_admin", "admin_pusat", "auditor"]}>
      {/* Filters */}
      <div className="flex flex-wrap items-end gap-3 mb-6 p-4 rounded-lg border">
        <div className="w-full lg:w-auto space-y-1">
          <label className="text-xs text-muted-foreground">Tanggal</label>
          <HistoryDateFilter
            dateFrom={dateFrom}
            dateTo={dateTo}
            onChange={(from, to) => {
              setRangeTouched(true);
              setFilter("dateFrom", from || undefined);
              setFilter("dateTo", to || undefined);
              setPage(0);
            }}
          />
        </div>
        <div className="w-full sm:w-auto space-y-1">
          <label className="text-xs text-muted-foreground">Cabang</label>
          <select
            value={selectedBranchId}
            onChange={(e) => {
              setFilter("branchId", e.target.value);
              setPage(0);
            }}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm block"
          >
            <option value="">Semua Cabang</option>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </div>
        <div className="w-full sm:w-auto space-y-1">
          <label className="text-xs text-muted-foreground">Channel</label>
          <select
            value={selectedChannel}
            onChange={(e) => {
              setFilter("channel", e.target.value);
              setPage(0);
            }}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm block"
          >
            {CHANNELS.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
        <div className="w-full sm:w-auto space-y-1">
          <label className="text-xs text-muted-foreground">Status Periksa</label>
          <select
            value={selectedVerified}
            onChange={(e) => {
              setFilter("verified", e.target.value === "all" ? undefined : e.target.value);
              setPage(0);
            }}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm block"
          >
            <option value="all">Semua</option>
            <option value="verified">Sudah Diperiksa</option>
            <option value="unverified">Belum Diperiksa</option>
          </select>
        </div>
        <div className="w-full sm:flex-1 sm:min-w-[200px] space-y-1">
          <label className="text-xs text-muted-foreground">Cari</label>
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <input
              type="text"
              placeholder="Kode order, nama, catatan…"
              value={searchQuery}
              onChange={(e) => setFilter("q", e.target.value)}
              className="h-9 w-full rounded-md border border-input bg-background pl-8 pr-3 text-sm block"
            />
          </div>
        </div>
      </div>

      {/* Summary bar — Void transactions are excluded from totals */}
      <div className="mb-6">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 py-3 px-4 rounded-lg border bg-muted/30">
          <SummaryItem label="Order" value={String(summary?.totals.orderCount ?? 0)} />
          <SummaryItem label="Omzet" value={formatRp(summary?.totals.totalAmount ?? 0)} />
          <SummaryItem label="HPP" value={formatRp(summary?.totals.totalCogs ?? 0)} />
          <SummaryItem
            label="Profit"
            value={formatRp((summary?.totals.totalAmount ?? 0) - (summary?.totals.totalCogs ?? 0))}
            positive={(summary?.totals.totalAmount ?? 0) - (summary?.totals.totalCogs ?? 0) >= 0}
          />
        </div>
        <p className="mt-1.5 px-1 text-xs text-muted-foreground">
          Total di atas tidak termasuk transaksi Void.
        </p>
      </div>

      {/* Channel breakdown */}
      {summary?.byChannel && summary.byChannel.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-6">
          {summary.byChannel.map((ch) => (
            <div
              key={ch.channel}
              className="flex items-center gap-2 px-3 py-1.5 rounded-md border text-sm"
            >
              <span
                className={`inline-block w-2 h-2 rounded-full ${lookupLabel(CHANNEL_COLORS, ch.channel) ?? "bg-gray-300"}`}
              />
              <span className="text-muted-foreground">{channelLabel(ch.channel)}:</span>
              <span className="font-medium tabular-nums">{ch.orderCount} order</span>
              <span className="text-muted-foreground">·</span>
              <span className="font-medium tabular-nums">{formatRp(ch.totalAmount ?? 0)}</span>
            </div>
          ))}
        </div>
      )}

      {/* Mobile: card list */}
      <div className="md:hidden space-y-3">
        {isLoading ? (
          <div className="rounded-lg border p-8 text-center text-sm text-muted-foreground">
            Memuat data…
          </div>
        ) : filteredOrders.length > 0 ? (
          filteredOrders.map((order) => (
            <MobileOrderCard
              key={order.id}
              order={order}
              branchName={branches.find((b) => b.id === order.branchId)?.name ?? "-"}
              onEdit={() => {
                setEditingOrder(order);
                setEditModalOpen(true);
              }}
              onDelete={() => {
                setDeletingOrder(order);
                setDeleteModalOpen(true);
              }}
              onToggleVerified={(verified) => verifyMutation.mutate({ id: order.id, verified })}
              canEdit={canEdit}
            />
          ))
        ) : (
          <div className="rounded-lg border p-8 text-center text-sm text-muted-foreground">
            Tidak ada data penjualan
          </div>
        )}
      </div>

      {/* Desktop: data table */}
      <div className="hidden md:block rounded-lg border overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50">
                <th className="text-left py-2.5 px-3 font-medium w-8" />
                <th className="text-left py-2.5 px-3 font-medium">Tanggal</th>
                <th className="text-left py-2.5 px-3 font-medium">Channel</th>
                <th className="text-left py-2.5 px-3 font-medium">Cabang</th>
                <th className="text-left py-2.5 px-3 font-medium">Kode Order</th>
                <th className="text-right py-2.5 px-3 font-medium">Item</th>
                <th className="text-right py-2.5 px-3 font-medium">Omzet</th>
                <th className="text-right py-2.5 px-3 font-medium">HPP</th>
                <th className="text-right py-2.5 px-3 font-medium">Profit</th>
                <th className="text-right py-2.5 px-3 font-medium w-20">Aksi</th>
              </tr>
            </thead>
            <tbody>
              {isLoading ? (
                <tr>
                  <td colSpan={10} className="py-12 text-center text-muted-foreground">
                    Memuat data…
                  </td>
                </tr>
              ) : filteredOrders.length > 0 ? (
                filteredOrders.map((order) => (
                  <OrderRow
                    key={order.id}
                    order={order}
                    branchName={branches.find((b) => b.id === order.branchId)?.name ?? "-"}
                    onEdit={() => {
                      setEditingOrder(order);
                      setEditModalOpen(true);
                    }}
                    onDelete={() => {
                      setDeletingOrder(order);
                      setDeleteModalOpen(true);
                    }}
                    onToggleVerified={(verified) =>
                      verifyMutation.mutate({ id: order.id, verified })
                    }
                    canEdit={canEdit}
                  />
                ))
              ) : (
                <tr>
                  <td colSpan={10} className="py-12 text-center text-muted-foreground">
                    Tidak ada data penjualan
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Pagination */}
      {salesData && salesData.total > limit && (
        <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-3 mt-4">
          <p className="text-sm text-muted-foreground">
            Menampilkan {page * limit + 1}–{Math.min((page + 1) * limit, salesData.total)} dari{" "}
            {salesData.total}
          </p>
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              onClick={() => setPage(Math.max(0, page - 1))}
              disabled={page === 0}
              className="h-9 min-w-[96px] px-3 rounded-md border text-sm disabled:opacity-50"
            >
              Sebelumnya
            </button>
            <button
              type="button"
              onClick={() => setPage(page + 1)}
              disabled={(page + 1) * limit >= salesData.total}
              className="h-9 min-w-[96px] px-3 rounded-md border text-sm disabled:opacity-50"
            >
              Selanjutnya
            </button>
          </div>
        </div>
      )}

      {/* Edit/Create Modal */}
      {editModalOpen && (
        <OrderEditModal
          order={editingOrder}
          recipes={recipes ?? []}
          branches={branches}
          defaultDate={dateFrom || undefined}
          onClose={() => {
            setEditModalOpen(false);
            setEditingOrder(null);
          }}
          onSaved={() => {
            setEditModalOpen(false);
            setEditingOrder(null);
            void queryClient.invalidateQueries({ queryKey: ["sales-data"] });
            void queryClient.invalidateQueries({ queryKey: ["sales-summary"] });
          }}
        />
      )}

      {/* Delete Confirmation */}
      <Modal
        open={deleteModalOpen}
        onClose={() => {
          setDeleteModalOpen(false);
          setDeletingOrder(null);
        }}
        title="Hapus Pesanan"
      >
        <p className="text-sm text-muted-foreground mb-4">
          Yakin ingin menghapus pesanan{" "}
          <span className="font-medium text-foreground">{deletingOrder?.orderCode ?? "-"}</span>?
          Tindakan ini tidak dapat dibatalkan.
        </p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() => {
              setDeleteModalOpen(false);
              setDeletingOrder(null);
            }}
            className="h-9 px-4 rounded-md border text-sm"
          >
            Batal
          </button>
          <button
            type="button"
            onClick={handleDelete}
            disabled={deleteMutation.isPending}
            className="h-9 px-4 rounded-md bg-destructive text-white text-sm disabled:opacity-50"
          >
            {deleteMutation.isPending ? "Menghapus…" : "Hapus"}
          </button>
        </div>
      </Modal>
    </RoleGuard>
  );
}

/* ─── Order Row ──────────────────────────────────────────────── */

function OrderRow({
  order,
  branchName,
  onEdit,
  onDelete,
  onToggleVerified,
  canEdit,
}: {
  order: any;
  branchName: string;
  onEdit: () => void;
  onDelete: () => void;
  onToggleVerified: (verified: boolean) => void;
  canEdit: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const profit = order.totalAmount - order.totalCogs;
  const isVoid = order.status === "Void";

  // Lazily fetch the menu items sold in this order only when the row is
  // expanded, so the list view stays light (one query per expanded order).
  const { data: detail, isLoading: detailLoading } = useQuery({
    queryKey: ["sales-order-detail", order.id],
    queryFn: () => getSalesOrderDetail({ data: { id: order.id } }),
    enabled: expanded,
  });

  return (
    <>
      <tr
        className={`border-b hover:bg-muted/30 ${isVoid ? "bg-muted/40 text-muted-foreground" : ""}`}
      >
        <td className="py-2 px-3">
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
            aria-label={expanded ? "Sembunyikan detail" : "Lihat detail"}
            className="p-1 hover:bg-muted rounded"
          >
            {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          </button>
        </td>
        <td className="py-2 px-3 text-muted-foreground">
          {order.createdAt
            ? new Date(order.createdAt).toLocaleDateString("id-ID", {
                timeZone: "Asia/Jakarta",
                day: "numeric",
                month: "short",
              })
            : "-"}
        </td>
        <td className="py-2 px-3">
          <span
            className={`inline-block px-2 py-0.5 rounded text-xs font-medium ${lookupLabel(CHANNEL_COLORS, order.channel) ?? "bg-gray-100"}`}
          >
            {channelLabel(order.channel)}
          </span>
        </td>
        <td className="py-2 px-3">{branchName}</td>
        <td className="py-2 px-3 font-medium">
          <span className="flex items-center gap-1.5 flex-wrap">
            <span className={isVoid ? "line-through" : ""}>{order.orderCode ?? "-"}</span>
            {isVoid && (
              <span
                className="inline-block px-1.5 py-0.5 rounded text-[11px] font-semibold bg-gray-200 text-gray-600 dark:bg-gray-700 dark:text-gray-200"
                title={order.voidReason ?? "Void"}
              >
                Void
              </span>
            )}
            {order.verified && (
              <span
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[11px] font-semibold bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
                title="Sudah diperiksa"
              >
                <BadgeCheck className="h-3 w-3" />
                Diperiksa
              </span>
            )}
          </span>
        </td>
        <td className="py-2 px-3 text-right tabular-nums">{order.itemCount}</td>
        <td className="py-2 px-3 text-right tabular-nums font-medium">
          {formatRp(order.totalAmount)}
        </td>
        <td className="py-2 px-3 text-right tabular-nums text-muted-foreground">
          {formatRp(order.totalCogs)}
        </td>
        <td
          className={`py-2 px-3 text-right tabular-nums font-medium ${profit >= 0 ? "text-emerald-600" : "text-destructive"}`}
        >
          {formatRp(profit)}
        </td>
        <td className="py-2 px-3 text-right">
          {canEdit && (
            <div className="flex justify-end gap-1">
              <button
                type="button"
                onClick={() => onToggleVerified(!order.verified)}
                className={`p-1.5 rounded ${
                  order.verified
                    ? "text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
                    : "hover:bg-muted text-muted-foreground"
                }`}
                title={order.verified ? "Lepas tanda diperiksa" : "Tandai sudah diperiksa"}
                aria-pressed={Boolean(order.verified)}
              >
                <BadgeCheck className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={onEdit}
                className="p-1.5 rounded hover:bg-muted"
                title="Edit"
              >
                <Pencil className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={onDelete}
                className="p-1.5 rounded hover:bg-destructive/10 text-destructive"
                title="Hapus"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          )}
        </td>
      </tr>
      {expanded && (
        <tr className="bg-muted/20">
          <td colSpan={10} className="px-6 py-3">
            <div className="space-y-3">
              {/* Menu items sold */}
              <div>
                <p className="text-xs font-medium text-muted-foreground mb-1.5">Menu Terjual</p>
                {detailLoading ? (
                  <p className="text-xs text-muted-foreground">Memuat menu…</p>
                ) : detail?.items && detail.items.length > 0 ? (
                  <div className="rounded-md border bg-background overflow-hidden">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="border-b bg-muted/50">
                          <th className="text-left py-1.5 px-3 font-medium">Menu</th>
                          <th className="text-right py-1.5 px-2 font-medium w-14">Qty</th>
                          <th className="text-right py-1.5 px-2 font-medium w-28">Harga</th>
                          <th className="text-right py-1.5 px-2 font-medium w-28">HPP</th>
                          <th className="text-right py-1.5 px-2 font-medium w-28">Profit</th>
                          <th className="text-right py-1.5 px-3 font-medium w-28">Subtotal</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.items.map((item: any) => {
                          const lineTotal = (item.price ?? 0) * item.quantity;
                          const lineCogs = (item.cogsAtTransaction ?? 0) * item.quantity;
                          const lineProfit = lineTotal - lineCogs;
                          return (
                            <tr key={item.id ?? item.recipeId} className="border-b last:border-b-0">
                              <td className="py-1.5 px-3">
                                <span>{item.recipeName ?? "-"}</span>
                                {item.modifiers?.length > 0 && (
                                  <div className="text-muted-foreground">
                                    {appliedModifierLines(item.modifiers).map((line, i) => (
                                      <div key={i}>{line}</div>
                                    ))}
                                  </div>
                                )}
                                {item.notes && (
                                  <span className="text-muted-foreground ml-1">({item.notes})</span>
                                )}
                              </td>
                              <td className="py-1.5 px-2 text-right tabular-nums">
                                {item.quantity}
                              </td>
                              <td className="py-1.5 px-2 text-right tabular-nums">
                                {formatRp(item.price)}
                              </td>
                              <td className="py-1.5 px-2 text-right tabular-nums text-muted-foreground">
                                {formatRp(lineCogs)}
                              </td>
                              <td
                                className={`py-1.5 px-2 text-right tabular-nums font-medium ${lineProfit >= 0 ? "text-emerald-600" : "text-destructive"}`}
                              >
                                {formatRp(lineProfit)}
                              </td>
                              <td className="py-1.5 px-3 text-right tabular-nums font-medium">
                                {formatRp(lineTotal)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">Tidak ada item.</p>
                )}
              </div>

              {/* Order metadata */}
              <div className="text-xs text-muted-foreground space-y-1">
                {order.customerName && <p>Pelanggan: {order.customerName}</p>}
                {order.notes && <p>Catatan: {order.notes}</p>}
                <p>
                  Subtotal: {formatRp(order.subtotal)} · Diskon:{" "}
                  {formatRp(order.merchantDiscount + order.platformDiscount)} · Pajak:{" "}
                  {formatRp(order.taxAmount)} · MDR: {formatRp(order.mdrFee)} · Net:{" "}
                  {formatRp(order.netSales)}
                </p>
                <p className="text-muted-foreground/70">
                  ID: {shortOrderId(order.id)} · Dibuat:{" "}
                  {order.createdAt
                    ? new Date(order.createdAt).toLocaleString("id-ID", {
                        timeZone: "Asia/Jakarta",
                      })
                    : "-"}
                </p>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

/* ─── Mobile Order Card ──────────────────────────────────────── */

function MobileOrderCard({
  order,
  branchName,
  onEdit,
  onDelete,
  onToggleVerified,
  canEdit,
}: {
  order: any;
  branchName: string;
  onEdit: () => void;
  onDelete: () => void;
  onToggleVerified: (verified: boolean) => void;
  canEdit: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const profit = order.totalAmount - order.totalCogs;
  const isVoid = order.status === "Void";

  // Same lazy detail fetch as the desktop row — shares the query cache so
  // switching breakpoints never refetches an already-opened order.
  const { data: detail, isLoading: detailLoading } = useQuery({
    queryKey: ["sales-order-detail", order.id],
    queryFn: () => getSalesOrderDetail({ data: { id: order.id } }),
    enabled: expanded,
  });

  return (
    <div
      className={`rounded-xl border bg-card p-3.5 shadow-xs ${isVoid ? "opacity-70 bg-muted/40" : ""}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground flex-wrap">
            {isVoid && (
              <span
                className="inline-block px-1.5 py-0.5 rounded text-[11px] font-semibold bg-gray-200 text-gray-600 dark:bg-gray-700 dark:text-gray-200"
                title={order.voidReason ?? "Void"}
              >
                Void
              </span>
            )}
            {order.verified && (
              <span
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[11px] font-semibold bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
                title="Sudah diperiksa"
              >
                <BadgeCheck className="h-3 w-3" />
                Diperiksa
              </span>
            )}
            <CalendarDays className="h-3 w-3 shrink-0" />
            {order.createdAt
              ? new Date(order.createdAt).toLocaleDateString("id-ID", {
                  timeZone: "Asia/Jakarta",
                  day: "numeric",
                  month: "short",
                })
              : "-"}
            <span className="text-muted-foreground">•</span>
            <span className="font-medium truncate">{order.orderCode ?? "-"}</span>
          </div>
          {order.customerName && (
            <div className="font-medium text-sm truncate mt-1">{order.customerName}</div>
          )}
          <div className="mt-1 flex items-center gap-1.5 flex-wrap">
            <span
              className={`inline-block px-2 py-0.5 rounded text-xs font-medium ${lookupLabel(CHANNEL_COLORS, order.channel) ?? "bg-gray-100"}`}
            >
              {channelLabel(order.channel)}
            </span>
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground min-w-0">
              <Store className="h-3 w-3 shrink-0" />
              <span className="truncate">{branchName}</span>
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          aria-label={expanded ? "Sembunyikan detail" : "Lihat detail"}
          className="shrink-0 p-1.5 rounded hover:bg-muted text-muted-foreground"
        >
          {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </button>
      </div>

      <div className="mt-2.5 space-y-2 border-t pt-2.5">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-xs text-muted-foreground">Omzet</span>
          <span className="text-sm font-semibold tabular-nums">{formatRp(order.totalAmount)}</span>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">HPP</p>
            <p className="truncate text-sm tabular-nums text-muted-foreground">
              {formatRp(order.totalCogs)}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">Profit</p>
            <p
              className={`truncate text-sm font-semibold tabular-nums ${profit >= 0 ? "text-emerald-600" : "text-destructive"}`}
            >
              {formatRp(profit)}
            </p>
          </div>
        </div>
      </div>

      {canEdit && (
        <div className="mt-2.5 flex items-center justify-end gap-2 border-t pt-2.5">
          <button
            type="button"
            onClick={() => onToggleVerified(!order.verified)}
            className={`inline-flex h-9 items-center gap-1 rounded-full border px-3 text-xs font-medium ${
              order.verified
                ? "border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300"
                : "bg-background hover:bg-muted"
            }`}
          >
            <BadgeCheck className="h-3.5 w-3.5" />
            {order.verified ? "Diperiksa" : "Tandai Diperiksa"}
          </button>
          <button
            type="button"
            onClick={onEdit}
            className="inline-flex h-9 items-center gap-1 rounded-full border bg-background px-3 text-xs font-medium hover:bg-muted"
          >
            <Pencil className="h-3.5 w-3.5" />
            Edit
          </button>
          <button
            type="button"
            onClick={onDelete}
            className="inline-flex h-9 items-center gap-1 rounded-full bg-destructive px-3 text-xs font-medium text-destructive-foreground hover:bg-destructive/90"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Hapus
          </button>
        </div>
      )}

      {expanded && (
        <div className="mt-2.5 space-y-3 border-t pt-2.5">
          <div>
            <p className="text-xs font-medium text-muted-foreground mb-1.5">Menu Terjual</p>
            {detailLoading ? (
              <p className="text-xs text-muted-foreground">Memuat menu…</p>
            ) : detail?.items && detail.items.length > 0 ? (
              <div className="divide-y divide-border rounded-md border bg-background">
                {detail.items.map((item: any) => {
                  const lineTotal = (item.price ?? 0) * item.quantity;
                  const lineCogs = (item.cogsAtTransaction ?? 0) * item.quantity;
                  const lineProfit = lineTotal - lineCogs;
                  return (
                    <div key={item.id ?? item.recipeId} className="px-3 py-2">
                      <div className="flex items-baseline justify-between gap-2">
                        <div className="min-w-0 text-xs font-medium">
                          <span className="truncate">{item.recipeName ?? "-"}</span>
                          {item.modifiers?.length > 0 && (
                            <div className="text-muted-foreground font-normal">
                              {appliedModifierLines(item.modifiers).map((line, i) => (
                                <div key={i} className="truncate">
                                  {line}
                                </div>
                              ))}
                            </div>
                          )}
                          {item.notes && (
                            <span className="ml-1 text-muted-foreground font-normal">
                              ({item.notes})
                            </span>
                          )}
                        </div>
                        <span className="shrink-0 text-xs tabular-nums">{item.quantity}×</span>
                      </div>
                      <div className="mt-0.5 flex items-center justify-between text-xs text-muted-foreground">
                        <span className="tabular-nums">{formatRp(item.price)}</span>
                        <span className="tabular-nums">HPP {formatRp(lineCogs)}</span>
                      </div>
                      <div className="mt-0.5 flex items-center justify-between text-xs">
                        <span
                          className={`font-medium tabular-nums ${lineProfit >= 0 ? "text-emerald-600" : "text-destructive"}`}
                        >
                          {formatRp(lineProfit)}
                        </span>
                        <span className="font-medium tabular-nums">{formatRp(lineTotal)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">Tidak ada item.</p>
            )}
          </div>

          <div className="space-y-1 text-xs text-muted-foreground">
            {order.notes && <p>Catatan: {order.notes}</p>}
            <p>
              Subtotal: {formatRp(order.subtotal)} · Diskon:{" "}
              {formatRp(order.merchantDiscount + order.platformDiscount)} · Pajak:{" "}
              {formatRp(order.taxAmount)} · MDR: {formatRp(order.mdrFee)} · Net:{" "}
              {formatRp(order.netSales)}
            </p>
            <p className="text-muted-foreground/70">
              ID: {shortOrderId(order.id)} · Dibuat:{" "}
              {order.createdAt
                ? new Date(order.createdAt).toLocaleString("id-ID", {
                    timeZone: "Asia/Jakarta",
                  })
                : "-"}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

/* ─── Summary Item (inline) ──────────────────────────────────── */

function SummaryItem({
  label,
  value,
  positive,
}: {
  label: string;
  value: string;
  positive?: boolean;
}) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span
        className={`text-sm font-semibold tabular-nums ${
          positive === false ? "text-destructive" : positive ? "text-emerald-600" : ""
        }`}
      >
        {value}
      </span>
    </div>
  );
}

/* ─── Sales item modifier picker ─────────────────────────────── */

function SalesItemModifierPicker({
  recipe,
  initial,
  initialNotes,
  onClose,
  onConfirm,
}: {
  recipe: { id: string; name: string; basePrice: number };
  initial: CartModifier[];
  initialNotes: string;
  onClose: () => void;
  onConfirm: (modifiers: CartModifier[], notes: string) => void;
}) {
  const { data: groups, isLoading } = useQuery({
    queryKey: ["sales-recipe-modifiers", recipe.id],
    queryFn: () => getSalesRecipeModifiers({ data: { recipeId: recipe.id } }),
  });

  if (isLoading) {
    return (
      <Modal open onClose={onClose} title="Modifier">
        <p className="text-sm text-muted-foreground">Memuat modifier…</p>
      </Modal>
    );
  }

  if (!groups || groups.length === 0) {
    return (
      <Modal open onClose={onClose} title="Modifier">
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">Menu ini tidak punya modifier.</p>
          <div className="flex justify-end">
            <button type="button" onClick={onClose} className="h-9 px-4 rounded-md border text-sm">
              Tutup
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <ModifierModal
      item={{
        name: recipe.name,
        basePrice: recipe.basePrice,
        modifierGroups: groups,
      }}
      initial={initial}
      initialNotes={initialNotes}
      onClose={onClose}
      onConfirm={onConfirm}
      overlayClassName="z-[70]"
    />
  );
}

/* ─── Order Edit Modal ───────────────────────────────────────── */

interface OrderItemInput {
  id?: string;
  recipeId: string;
  quantity: number;
  price: number;
  notes?: string;
  selectedModifiers?: CartModifier[];
}

function OrderEditModal({
  order,
  recipes,
  branches,
  defaultDate,
  onClose,
  onSaved,
}: {
  order: any;
  recipes: { id: string; name: string; basePrice: number; totalCogs: number }[];
  branches: { id: string; name: string }[];
  defaultDate?: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const isEdit = !!order;

  const [branchId, setBranchId] = useState(order?.branchId ?? branches[0]?.id ?? "");
  const [channel, setChannel] = useState<(typeof ORDER_CHANNEL_VALUES)[number]>(
    order?.channel ?? "Gofood",
  );
  const [orderCode, setOrderCode] = useState(order?.orderCode ?? "");
  const [customerName, setCustomerName] = useState(order?.customerName ?? "");
  const [notes, setNotes] = useState(order?.notes ?? "");
  const [date, setDate] = useState(() => {
    if (order?.createdAt) {
      return toDateInputValue(order.createdAt);
    }
    return defaultDate ?? toDateInputValue(new Date());
  });
  const [items, setItems] = useState<OrderItemInput[]>([]);
  const [modifierTarget, setModifierTarget] = useState<number | null>(null);

  // Fetch order details if editing
  const { data: orderDetail, isLoading: orderLoading } = useQuery({
    queryKey: ["sales-order-detail", order?.id],
    queryFn: () => getSalesOrderDetail({ data: { id: order!.id } }),
    enabled: isEdit && !!order?.id,
  });

  // Initialize items from order detail
  useMemo(() => {
    if (orderDetail?.items) {
      setItems(
        orderDetail.items.map((i: any) => ({
          id: i.id,
          recipeId: i.recipeId,
          quantity: i.quantity,
          price: i.price,
          notes: i.notes ?? "",
          selectedModifiers: (i.modifiers ?? []).map((m: any) => ({
            groupId: m.modifierGroupId,
            modifierId: m.modifierId,
            name: m.modifierName ?? "Modifier",
            price: m.price ?? 0,
            isExclusion: m.isExclusion ?? false,
          })),
        })),
      );
    }
  }, [orderDetail]);

  // Add empty item row
  const addItem = useCallback(() => {
    setItems((prev) => [
      ...prev,
      { recipeId: recipes[0]?.id ?? "", quantity: 1, price: 0, selectedModifiers: [] },
    ]);
  }, [recipes]);

  // Remove item row
  const removeItem = useCallback((index: number) => {
    setItems((prev) => prev.filter((_, i) => i !== index));
  }, []);

  // Update item
  const updateItem = useCallback((index: number, field: keyof OrderItemInput, value: any) => {
    setItems((prev) => prev.map((item, i) => (i === index ? { ...item, [field]: value } : item)));
  }, []);

  // Changing the menu invalidates the old modifier selection.
  const changeRecipe = useCallback((index: number, recipeId: string) => {
    setItems((prev) =>
      prev.map((item, i) => (i === index ? { ...item, recipeId, selectedModifiers: [] } : item)),
    );
  }, []);

  // Apply the picker result. Keep an operator-edited price; only refresh a
  // price that still looks like the menu/modifier suggestion.
  const applyModifiers = useCallback(
    (index: number, modifiers: CartModifier[], itemNotes: string) => {
      setItems((prev) =>
        prev.map((item, i) => {
          if (i !== index) return item;
          const basePrice = recipes.find((r) => r.id === item.recipeId)?.basePrice ?? 0;
          const newModTotal = modifiers.reduce((sum, m) => sum + m.price, 0);
          const oldModTotal = (item.selectedModifiers ?? []).reduce((sum, m) => sum + m.price, 0);
          const previousSuggested = basePrice + oldModTotal;
          const shouldRefreshPrice =
            item.price === 0 || item.price === basePrice || item.price === previousSuggested;
          return {
            ...item,
            selectedModifiers: modifiers,
            notes: itemNotes,
            price: shouldRefreshPrice ? basePrice + newModTotal : item.price,
          };
        }),
      );
      setModifierTarget(null);
    },
    [recipes],
  );

  // Calculate totals
  const subtotal = useMemo(
    () => items.reduce((sum, item) => sum + item.price * item.quantity, 0),
    [items],
  );

  const modifierItem = modifierTarget !== null ? items[modifierTarget] : undefined;
  const modifierRecipe = modifierItem
    ? recipes.find((recipe) => recipe.id === modifierItem.recipeId)
    : undefined;

  // Save mutation
  const saveMutation = useMutation({
    mutationFn: async () => {
      const payload = {
        branchId,
        channel,
        orderCode: orderCode || undefined,
        customerName: customerName || undefined,
        notes: notes || undefined,
        date,
        items: items
          .filter((i) => i.recipeId && i.quantity > 0)
          .map((i) => ({
            id: i.id,
            recipeId: i.recipeId,
            quantity: i.quantity,
            price: i.price,
            notes: i.notes,
            selectedModifiers: (i.selectedModifiers ?? []).map((m) => ({
              groupId: m.groupId,
              modifierId: m.modifierId,
              isExclusion: m.isExclusion,
              price: m.price,
            })),
          })),
      };

      if (isEdit) {
        return updateSalesOrder({ data: { id: order.id, ...payload } });
      }
      return createSalesOrder({ data: payload });
    },
    onSuccess: () => {
      toast.success(isEdit ? "Pesanan berhasil diubah" : "Pesanan berhasil dibuat");
      onSaved();
    },
    onError: (err: Error) => {
      toast.error("Gagal menyimpan", { description: err.message });
    },
  });

  const isValid =
    branchId && channel && items.length > 0 && items.every((i) => i.recipeId && i.quantity > 0);

  return (
    <>
      <Modal open onClose={onClose} title={isEdit ? "Edit Pesanan" : "Tambah Pesanan"} size="xl">
        {isEdit && orderLoading ? (
          <div className="py-8 text-center text-muted-foreground">Memuat detail…</div>
        ) : (
          <div className="space-y-4 max-h-[70vh] overflow-y-auto">
            {/* Basic Info */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs text-muted-foreground">Tanggal</label>
                <DateInput
                  value={date}
                  onChange={(iso) => setDate(iso)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-muted-foreground">Channel</label>
                <select
                  value={channel}
                  onChange={(e) =>
                    // SAFETY: the channel select only offers the five literal
                    // channel options rendered below.
                    setChannel(e.target.value as (typeof ORDER_CHANNEL_VALUES)[number])
                  }
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  {CHANNELS.filter((c) => c.value !== "all").map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-xs text-muted-foreground">Cabang</label>
                <select
                  value={branchId}
                  onChange={(e) => setBranchId(e.target.value)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  {branches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-xs text-muted-foreground">Kode Order</label>
                <input
                  type="text"
                  value={orderCode}
                  onChange={(e) => setOrderCode(e.target.value)}
                  placeholder="INV/xxx/..."
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-muted-foreground">Pelanggan</label>
                <input
                  type="text"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder="Nama pelanggan"
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-muted-foreground">Catatan</label>
                <input
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Catatan"
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                />
              </div>
            </div>

            {/* Items */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-xs text-muted-foreground font-medium">Item</label>
                <button
                  type="button"
                  onClick={addItem}
                  className="h-7 px-2 rounded border text-xs flex items-center gap-1 hover:bg-muted"
                >
                  <Plus className="h-3 w-3" /> Tambah Item
                </button>
              </div>
              {/* Mobile: stacked item rows */}
              <div className="md:hidden space-y-2">
                {items.map((item, i) => (
                  <div key={i} className="rounded-lg border p-3">
                    <div className="flex items-start gap-2">
                      <select
                        value={item.recipeId}
                        onChange={(e) => changeRecipe(i, e.target.value)}
                        className="h-9 min-w-0 flex-1 rounded border border-input bg-background px-2 text-sm"
                      >
                        <option value="">Pilih menu…</option>
                        {recipes.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => removeItem(i)}
                        title="Hapus item"
                        className="shrink-0 p-2 rounded hover:bg-destructive/10 text-destructive"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                    <div className="mt-2 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => setModifierTarget(i)}
                          disabled={!item.recipeId}
                          className="inline-flex h-8 items-center gap-1 rounded border px-2 text-xs hover:bg-muted disabled:opacity-50"
                        >
                          <SlidersHorizontal className="h-3 w-3" />
                          Modifier
                        </button>
                        {item.selectedModifiers?.length ? (
                          <span className="min-w-0 truncate text-xs text-muted-foreground">
                            {item.selectedModifiers.map((m) => m.name).join(", ")}
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">Tanpa modifier</span>
                        )}
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div className="space-y-1">
                          <label className="block text-xs text-muted-foreground">Qty</label>
                          <input
                            type="number"
                            min={1}
                            value={item.quantity}
                            onChange={(e) => updateItem(i, "quantity", Number(e.target.value) || 1)}
                            className="h-9 w-full rounded border border-input bg-background px-2 text-sm text-right tabular-nums"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="block text-xs text-muted-foreground">Harga</label>
                          <MoneyInput
                            value={item.price}
                            onChange={(raw) => updateItem(i, "price", raw ?? 0)}
                          />
                        </div>
                      </div>
                      <div className="flex h-9 items-center justify-between rounded-md border px-2">
                        <span className="text-xs text-muted-foreground">Subtotal</span>
                        <span className="text-sm font-medium tabular-nums">
                          {formatRp(item.price * item.quantity)}
                        </span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {/* Desktop: item table */}
              <div className="hidden md:block rounded-lg border overflow-hidden">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b bg-muted/50">
                      <th className="text-left py-2 px-3 font-medium text-xs">Menu</th>
                      <th className="text-right py-2 px-2 font-medium text-xs w-20">Qty</th>
                      <th className="text-right py-2 px-2 font-medium text-xs w-28">Harga</th>
                      <th className="text-right py-2 px-2 font-medium text-xs w-28">Subtotal</th>
                      <th className="w-8" />
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item, i) => {
                      return (
                        <tr key={i} className="border-b last:border-b-0">
                          <td className="py-1.5 px-3">
                            <select
                              value={item.recipeId}
                              onChange={(e) => changeRecipe(i, e.target.value)}
                              className="h-8 w-full rounded border border-input bg-background px-2 text-sm"
                            >
                              <option value="">Pilih menu…</option>
                              {recipes.map((r) => (
                                <option key={r.id} value={r.id}>
                                  {r.name}
                                </option>
                              ))}
                            </select>
                            <div className="mt-1 flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => setModifierTarget(i)}
                                disabled={!item.recipeId}
                                className="inline-flex h-6 items-center gap-1 rounded border px-1.5 text-[11px] hover:bg-muted disabled:opacity-50"
                              >
                                <SlidersHorizontal className="h-3 w-3" />
                                Modifier
                              </button>
                              {item.selectedModifiers?.length ? (
                                <span className="min-w-0 truncate text-[11px] text-muted-foreground">
                                  {item.selectedModifiers.map((m) => m.name).join(", ")}
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td className="py-1.5 px-2">
                            <input
                              type="number"
                              min={1}
                              value={item.quantity}
                              onChange={(e) =>
                                updateItem(i, "quantity", Number(e.target.value) || 1)
                              }
                              className="h-8 w-full rounded border border-input bg-background px-2 text-sm text-right tabular-nums"
                            />
                          </td>
                          <td className="py-1.5 px-2">
                            <MoneyInput
                              value={item.price}
                              onChange={(raw) => updateItem(i, "price", raw ?? 0)}
                            />
                          </td>
                          <td className="py-1.5 px-2 text-right tabular-nums text-sm">
                            {formatRp(item.price * item.quantity)}
                          </td>
                          <td className="py-1.5 px-1">
                            <button
                              type="button"
                              onClick={() => removeItem(i)}
                              className="p-1 rounded hover:bg-destructive/10 text-destructive"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Total */}
            <div className="flex justify-between items-center py-2 border-t">
              <span className="text-sm font-medium">Total</span>
              <span className="text-lg font-semibold tabular-nums">{formatRp(subtotal)}</span>
            </div>

            {/* Actions */}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="h-9 px-4 rounded-md border text-sm"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={() => saveMutation.mutate()}
                disabled={!isValid || saveMutation.isPending}
                className="h-9 px-4 rounded-md bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50"
              >
                {saveMutation.isPending
                  ? "Menyimpan…"
                  : isEdit
                    ? "Simpan Perubahan"
                    : "Buat Pesanan"}
              </button>
            </div>
          </div>
        )}
      </Modal>

      {modifierTarget !== null && modifierRecipe ? (
        <SalesItemModifierPicker
          recipe={modifierRecipe}
          initial={modifierItem?.selectedModifiers ?? []}
          initialNotes={modifierItem?.notes ?? ""}
          onClose={() => setModifierTarget(null)}
          onConfirm={(modifiers, itemNotes) => applyModifiers(modifierTarget, modifiers, itemNotes)}
        />
      ) : null}
    </>
  );
}
