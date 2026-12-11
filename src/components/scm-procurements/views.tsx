import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "#/components/ui/card";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { Textarea } from "#/components/ui/textarea";
import Modal from "#/components/ui/Modal";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "#/components/ui/select";
import { ScmItemTable, type ScmItemRow } from "./ScmItemTable";
import {
  missingRejectionReasonCount,
  receiveQuantitiesOf,
  receivedQuantityForItem,
} from "./receive-quantities";
import { QuantityInput } from "#/components/QuantityInput";
import { AuditLogCard } from "./AuditLogCard";
import {
  transitionProcurement,
  updateProcurementItem,
  updateProcurementDetails,
  addProcurementItem,
  removeProcurementItem,
  getCentralStockForProcurement,
  type ScmProcurementInvoiceLineItem,
} from "#/lib/server/scm-queries";
import { getIngredients } from "#/lib/server/ingredients";
import { openPrintDocument } from "#/lib/print-window";
import { procurementInvoicePrintUrl, procurementSuratJalanPrintUrl } from "#/lib/print-links";
import type { UnknownRecord } from "#/lib/unknown-record";
import { toast } from "sonner";
import { Plus, Trash2 } from "lucide-react";

// ---------------------------------------------------------------------------
// Shared layout primitives (same as Mutasi Stok views)
// ---------------------------------------------------------------------------

/** Section with consistent vertical rhythm */
function Section({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <div className={`space-y-3 ${className}`}>{children}</div>;
}

/** Section heading — lighter than a Card title, used outside Cards */
function SectionHeading({ children }: { children: React.ReactNode }) {
  return <h3 className="text-sm font-medium text-muted-foreground">{children}</h3>;
}

/** Primary action bar — thumbs-first: full-width stacked on mobile, sticky bottom */
function ActionBar({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex flex-col-reverse sm:flex-row sm:flex-wrap sm:justify-end items-stretch sm:items-center gap-2 pt-3 sm:pt-2 sticky bottom-0 bg-background -mx-4 px-4 sm:mx-0 sm:px-0 py-3 sm:py-0 border-t sm:border-0 z-10 safe-bottom">
      {children}
    </div>
  );
}

/** Divider between major sections */
function SectionDivider() {
  return <hr className="border-border" />;
}

/** Procurement row fields rendered by these views. */
export interface ProcurementRow {
  id: string;
  /** Header text the requester can still edit while the draft is not submitted. */
  requestSource: string | null;
  notes: string | null;
  rejectionReason: string | null;
  cancellationReason: string | null;
}

/** Procurement invoice fields rendered by these views. */
export interface ProcurementInvoiceRow {
  totalAmount: number;
  lineItems: Array<ScmProcurementInvoiceLineItem> | null;
}

/**
 * Shared props for all state views. The detail page passes the procurement
 * row and items. Audit log is fetched by the view itself via AuditLogCard
 * (paginated), so it's not in the props.
 */
export interface StateViewProps {
  procurement: ProcurementRow;
  items: ScmItemRow[];
  auditLog?: never; // no longer passed; use AuditLogCard
  invoice?: ProcurementInvoiceRow | null;
  showPrices?: boolean; // ID15: Hide prices for branch_admin
}

function rowsToItems(items: ScmItemRow[]): ScmItemRow[] {
  return items.map((it) => ({
    ...it,
    // CA's caDecision: leave as-is. The DB starts every item at "pending"
    // and the CA must explicitly click Setujui/Tolak on each row before
    // the primary "Setujui & Buat SJ" button activates. (ADR 0004 §1)
    // The earlier "default pending to approved" override silently flipped
    // decisions the CA never made — fixed in the layout phase.
    // CA's readyQuantity: default to the requested quantity. The input
    // shows this as the visual default (controlled), but the underlying
    // state is null until typed. Defaulting ensures the payload sends
    // the right value when the CA accepts-as-is.
    readyQuantity: it.readyQuantity ?? it.quantity ?? null,
    // BA's receivedQuantity: default to the picked quantity. The input
    // shows pickedQuantity as the visual default (controlled), but the
    // state is null until typed. Defaulting ensures accepting-as-is works
    // without the user having to type each row. A persisted rejection is
    // derived back into received so it can never be hidden (see
    // receivedQuantityForItem).
    receivedQuantity: receivedQuantityForItem(it),
  }));
}

/**
 * Map the invoice's frozen lineItems to ScmItemRow so the ScmItemTable
 * invoice-preview mode can render them. The invoice snapshot is the
 * source of truth for the invoice (frozen at finish-receive time); the
 * procurement items might have been touched since (eg a cancelled
 * procurement reverses the rejection quantities, but the invoice stays
 * frozen). Using the snapshot here keeps the detail page in sync with
 * the print window, which also reads from lineItems.
 */
function invoiceLineItemsToRows(lineItems: Array<ScmProcurementInvoiceLineItem>): ScmItemRow[] {
  return lineItems.map((li) => ({
    id: li.itemId,
    ingredientId: li.ingredientId,
    ingredientName: li.ingredientName,
    stockUnit: li.stockUnit ?? null,
    quantity: 0,
    readyQuantity: null,
    pickedQuantity: null,
    receivedQuantity: li.receivedQuantity,
    rejectedQuantity: li.rejectedQuantity,
    caDecision: li.caDecision,
    baDecision: li.baDecision,
    unitPrice: li.unitPrice,
    reason: li.reason,
  }));
}

/**
 * AuditLogSection — wraps AuditLogCard in a Card with the "Riwayat" title.
 * Each view renders this instead of inlining the Card markup.
 */
function AuditLogSection({ procurementId }: { procurementId: string }) {
  return (
    <div className="rounded-md border">
      <div className="border-b p-4">
        <h3 className="text-sm font-medium">Riwayat</h3>
      </div>
      <div className="p-4">
        <AuditLogCard procurementId={procurementId} />
      </div>
    </div>
  );
}

/**
 * SuratJalanButton — opens the printable SJ document in its own window.
 * The document is a URL, so there is nothing to fetch first: a dropped
 * connection cannot turn this into an error toast, and the window can be
 * reloaded.
 *
 * `blankQty` asks for the preparation sheet: same document, Qty column left
 * empty so the team packing the goods writes the shipped quantity by hand,
 * which is what the reviewer prints before any quantity is picked.
 */
function SuratJalanButton({
  procurementId,
  label = "Lihat Surat Jalan",
  blankQty = false,
  className,
}: {
  procurementId: string;
  label?: string;
  blankQty?: boolean;
  className?: string;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      className={className}
      title={blankQty ? "Cetak surat jalan dengan kolom qty kosong untuk diisi tangan" : undefined}
      onClick={() => openPrintDocument(procurementSuratJalanPrintUrl(procurementId, { blankQty }))}
    >
      {label}
    </Button>
  );
}

/**
 * InvoiceButton — opens the printable Invoice document in its own window.
 */
function InvoiceButton({
  procurementId,
  label = "Lihat Invoice",
}: {
  procurementId: string;
  label?: string;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => openPrintDocument(procurementInvoicePrintUrl(procurementId))}
    >
      {label}
    </Button>
  );
}

function useTransitionMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (vars: { procurementId: string; event: string; payload?: UnknownRecord }) =>
      transitionProcurement({
        data: {
          procurementId: vars.procurementId,
          event: vars.event,
          payload: vars.payload ?? {},
        },
      }),
    onSuccess: (data, vars) => {
      // A transition can fail as a *domain* failure ({ success: false }) —
      // e.g. accept-and-ship with insufficient Central stock (issue #92) —
      // or as a thrown server error. Surface both to the user instead of
      // silently invalidating stale queries.
      if (!data.success) {
        toast.error(data.error.message);
        return;
      }
      // Invalidate all four detail-page queries, not just the
      // procurement header. A transition can change:
      //   - the procurement row (status, lastEventAt, etc.)
      //   - the items (e.g. setReceivedQuantities during finish-receive)
      //   - the invoice (createInvoiceSnapshot during finish-receive)
      // Skipping the items or invoice invalidation leaves stale
      // caches: the detail page shows "Total: Rp 0" right after
      // finish-receive because invoiceQ still has the old null data,
      // and only corrects itself after a hard reload. (Bug repro:
      // BA clicks "Selesai Review" -> total stays Rp 0 -> reload ->
      // total appears.) Invalidation is cheap (same-origin GET, the
      // server returns the same data for events that don't touch a
      // given query), so we just blanket-invalidate all four.
      void queryClient.invalidateQueries({ queryKey: ["scm-procurement", vars.procurementId] });
      void queryClient.invalidateQueries({ queryKey: ["scm-procurements"] });
      void queryClient.invalidateQueries({
        queryKey: ["scm-procurement-items", vars.procurementId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["scm-procurement-invoice", vars.procurementId],
      });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });
}

function useUpdateItemMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (vars: { procurementId: string; itemId: string; patch: UnknownRecord }) =>
      updateProcurementItem({
        data: { procurementId: vars.procurementId, itemId: vars.itemId, patch: vars.patch },
      }),
    onSuccess: (_d, vars) => {
      // Invalidate items + the procurement header. An item-update
      // doesn't create an invoice, so invoiceQ doesn't need to be
      // re-fetched here. (The header changes too because the
      // server updates lastEventAt.)
      void queryClient.invalidateQueries({
        queryKey: ["scm-procurement-items", vars.procurementId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["scm-procurement", vars.procurementId],
      });
    },
  });
}

// =============================================================================
// Draft — BA: editable form with Submit / Cancel
// =============================================================================
//
// Editable per ADR 0004 §3. BA can change quantities, add items, and
// remove items before submitting. Each change goes through the server
// immediately (no separate "save" step) so the audit log records every
// mutation.

/**
 * DraftDetailsForm — Keterangan (request_source) and Catatan (notes), editable
 * while the draft has not been submitted.
 *
 * The item table above saves on every keystroke; free text does not, so this is
 * an explicit save: nothing is written until "Simpan" is clicked, and the button
 * stays disabled while the fields still match what the server holds. Before
 * this existed the only way to fix a typo here was to cancel the draft and
 * re-enter every line.
 */
function DraftDetailsForm({ procurement }: { procurement: ProcurementRow }) {
  const queryClient = useQueryClient();
  const serverValues = {
    requestSource: procurement.requestSource ?? "",
    notes: procurement.notes ?? "",
  };
  const [values, setValues] = useState(serverValues);

  // Re-sync when the server row changes (a reload, or another tab saved). Only
  // reachable while the form is not dirty, so it cannot eat what is being typed.
  useEffect(() => {
    setValues({
      requestSource: procurement.requestSource ?? "",
      notes: procurement.notes ?? "",
    });
  }, [procurement.requestSource, procurement.notes]);

  const dirty =
    values.requestSource.trim() !== serverValues.requestSource.trim() ||
    values.notes.trim() !== serverValues.notes.trim();

  const saveM = useMutation({
    mutationFn: async () =>
      updateProcurementDetails({
        data: {
          procurementId: procurement.id,
          patch: { requestSource: values.requestSource, notes: values.notes },
        },
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["scm-procurement", procurement.id] });
      // The list shows Keterangan as a column.
      void queryClient.invalidateQueries({ queryKey: ["scm-procurements"] });
      toast.success("Keterangan & catatan tersimpan");
    },
    onError: (error: Error) => {
      toast.error("Gagal menyimpan keterangan", { description: error.message });
    },
  });

  return (
    <div>
      <SectionHeading>Keterangan &amp; Catatan</SectionHeading>
      <p className="text-sm text-muted-foreground mb-3">
        Terlihat oleh Admin Pusat saat review. Bisa diubah selama pengadaan masih Draft.
      </p>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="procurement-request-source">Keterangan (opsional)</Label>
          <Input
            id="procurement-request-source"
            placeholder="mis. WhatsApp, Telepon, Walk-in"
            value={values.requestSource}
            onChange={(e) => setValues((prev) => ({ ...prev, requestSource: e.target.value }))}
            className="h-11 sm:h-10 text-base sm:text-sm"
            maxLength={200}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="procurement-notes">Catatan (opsional)</Label>
          <Textarea
            id="procurement-notes"
            value={values.notes}
            onChange={(e) => setValues((prev) => ({ ...prev, notes: e.target.value }))}
            rows={2}
            className="text-base sm:text-sm"
            maxLength={2000}
          />
        </div>
      </div>
      <div className="flex justify-end mt-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => saveM.mutate()}
          disabled={!dirty || saveM.isPending}
        >
          {saveM.isPending ? "Menyimpan..." : "Simpan Keterangan"}
        </Button>
      </div>
    </div>
  );
}

export function DraftForm({ procurement, items, showPrices }: StateViewProps) {
  const transitionM = useTransitionMutation();
  const updateM = useUpdateItemMutation();
  const queryClient = useQueryClient();
  const [editableItems, setEditableItems] = useState<ScmItemRow[]>(() => rowsToItems(items));

  useEffect(() => {
    setEditableItems(rowsToItems(items));
  }, [items]);

  const handleItemChange = (itemId: string, patch: Partial<ScmItemRow>) => {
    setEditableItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, ...patch } : it)));
  };

  const persistQuantity = async (itemId: string, quantity: number | null | undefined) => {
    if (quantity === null || quantity === undefined) return;
    await updateM.mutateAsync({
      procurementId: procurement.id,
      itemId,
      patch: { quantity },
    });
  };

  const addM = useMutation({
    mutationFn: async (vars: { ingredientId: string; quantity: number }) =>
      addProcurementItem({
        data: {
          procurementId: procurement.id,
          ingredientId: vars.ingredientId,
          quantity: vars.quantity,
        },
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["scm-procurement-items", procurement.id] });
    },

    // Without this the failure is silent: call sites discard the rejected
    // promise with `void ...mutateAsync()`, so a refused action looked
    // exactly like an unresponsive control.
    onError: (error: Error) => {
      toast.error("Gagal menambah item Pengadaan", { description: error.message });
    },
  });

  const removeM = useMutation({
    mutationFn: async (itemId: string) =>
      removeProcurementItem({
        data: { procurementId: procurement.id, itemId },
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["scm-procurement-items", procurement.id] });
    },

    // Without this the failure is silent: call sites discard the rejected
    // promise with `void ...mutateAsync()`, so a refused action looked
    // exactly like an unresponsive control.
    onError: (error: Error) => {
      toast.error("Gagal menghapus item Pengadaan", { description: error.message });
    },
  });

  const [newIngredientId, setNewIngredientId] = useState("");
  const [newQuantity, setNewQuantity] = useState(1);

  const { data: allIngredients = [] } = useQuery({
    queryKey: ["ingredients"],
    queryFn: () => getIngredients({ data: {} }),
  });

  const availableToAdd = allIngredients.filter(
    (ing) => !editableItems.some((it) => it.ingredientId === ing.id),
  );

  function handleAdd() {
    if (!newIngredientId || newQuantity <= 0) return;
    addM.mutate(
      { ingredientId: newIngredientId, quantity: newQuantity },
      {
        onSuccess: () => {
          setNewIngredientId("");
          setNewQuantity(1);
        },
      },
    );
  }

  function handleRemove(itemId: string) {
    removeM.mutate(itemId);
  }

  return (
    <Section>
      <div>
        <SectionHeading>Item Pengadaan (Draft)</SectionHeading>
        <p className="text-sm text-muted-foreground mb-3">
          Ubah jumlah, tambah bahan, atau hapus bahan. Setiap perubahan langsung tersimpan dan
          tercatat di audit log.
        </p>
        <ScmItemTable
          mode="draft-edit"
          items={editableItems}
          showPrices={showPrices}
          onItemChange={(id, patch) => {
            handleItemChange(id, patch);
            if (patch.readyQuantity !== undefined) {
              void persistQuantity(id, patch.readyQuantity);
            }
          }}
          disabled={updateM.isPending}
        />
        {editableItems.length > 0 ? (
          <div className="flex justify-end mt-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                editableItems.forEach((it) => handleRemove(it.id));
              }}
              disabled={removeM.isPending}
            >
              <Trash2 className="h-4 w-4 text-destructive" />
              Hapus Semua Bahan
            </Button>
          </div>
        ) : null}
      </div>

      <SectionDivider />

      <div>
        <SectionHeading>Tambah Bahan</SectionHeading>
        <div className="flex flex-col sm:flex-row gap-2 mt-2">
          <Select value={newIngredientId} onValueChange={setNewIngredientId}>
            <SelectTrigger className="flex-1 h-11 sm:h-10 text-[16px] sm:text-sm">
              <SelectValue placeholder="Pilih bahan..." />
            </SelectTrigger>
            <SelectContent>
              {availableToAdd.length === 0 ? (
                <SelectItem value="__none__" disabled>
                  Semua bahan sudah ditambahkan
                </SelectItem>
              ) : (
                availableToAdd.map((ing) => (
                  <SelectItem key={ing.id} value={ing.id}>
                    {ing.name}
                    {showPrices
                      ? ` — Rp ${ing.averageCost.toLocaleString("id-ID")}/${ing.stockUnit}`
                      : ` — ${ing.stockUnit}`}
                  </SelectItem>
                ))
              )}
            </SelectContent>
          </Select>
          <div className="flex gap-2">
            <QuantityInput
              value={newQuantity}
              onChange={setNewQuantity}
              className="h-11 sm:h-10 flex-1 sm:w-24 text-base sm:text-sm"
            />
            <Button
              onClick={handleAdd}
              disabled={
                !newIngredientId ||
                newQuantity <= 0 ||
                addM.isPending ||
                availableToAdd.length === 0
              }
              className="h-11 sm:h-10 px-4 sm:px-3 whitespace-nowrap flex-1 sm:flex-none"
            >
              <Plus className="h-4 w-4" />
              Tambah
            </Button>
          </div>
        </div>
        {addM.isError ? (
          <p className="mt-2 text-sm text-destructive">
            {addM.error instanceof Error ? addM.error.message : String(addM.error)}
          </p>
        ) : null}
      </div>

      <SectionDivider />

      <DraftDetailsForm procurement={procurement} />

      <SectionDivider />

      <ActionBar>
        <Button
          onClick={() => transitionM.mutate({ procurementId: procurement.id, event: "cancel" })}
          variant="ghost"
          disabled={transitionM.isPending}
        >
          Batalkan
        </Button>
        <Button
          onClick={() => transitionM.mutate({ procurementId: procurement.id, event: "submit" })}
          disabled={transitionM.isPending || editableItems.length === 0}
        >
          {transitionM.isPending ? "Menyimpan..." : "Submit Pengadaan"}
        </Button>
      </ActionBar>
      <AuditLogSection procurementId={procurement.id} />
    </Section>
  );
}

// =============================================================================
// Pending — BA: read-only + Withdraw / Cancel; CA: Buka Review
// =============================================================================
export function PendingBaView({ procurement, items }: StateViewProps) {
  const transitionM = useTransitionMutation();
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Menunggu Review</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm text-muted-foreground">
            Pengadaan sudah disubmit. Admin Pusat akan membuka review. Anda masih bisa menariknya
            kembali.
          </p>
          <ScmItemTable mode="read-only" items={rowsToItems(items)} />
        </CardContent>
      </Card>
      <div className="flex flex-col sm:flex-row sm:justify-end gap-2 [&>button]:w-full sm:[&>button]:w-auto [&>button]:h-11 sm:[&>button]:h-10">
        <Button
          variant="ghost"
          disabled={transitionM.isPending}
          onClick={() => transitionM.mutate({ procurementId: procurement.id, event: "withdraw" })}
        >
          Tarik Kembali
        </Button>
        <Button
          variant="ghost"
          disabled={transitionM.isPending}
          onClick={() => transitionM.mutate({ procurementId: procurement.id, event: "cancel" })}
        >
          Batalkan
        </Button>
      </div>
      <AuditLogSection procurementId={procurement.id} />
    </div>
  );
}

// CA's view of a Pending procurement. Read-only content with a single
// "Buka Review" action that transitions Pending -> UnderReview. The queue
// itself lives on the list page (/scm-procurements?status=Pending) per
// ADR 0004 §2; this view is for when a CA lands here from a deep link
// or the sidebar badge.
export function PendingCaView({ procurement, items }: StateViewProps) {
  const transitionM = useTransitionMutation();
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Menunggu Review</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm text-muted-foreground">
            Pengadaan ini menunggu review. Buka review untuk mulai memutuskan item yang akan
            dikirim.
          </p>
          <ScmItemTable mode="read-only" items={rowsToItems(items)} />
        </CardContent>
      </Card>
      <div className="flex justify-end">
        <Button
          disabled={transitionM.isPending}
          onClick={() =>
            transitionM.mutate({ procurementId: procurement.id, event: "open-review" })
          }
        >
          {transitionM.isPending ? "Membuka Review..." : "Buka Review"}
        </Button>
      </div>
      <AuditLogSection procurementId={procurement.id} />
    </div>
  );
}

// =============================================================================
// UnderReview — CA: interactive table; BA: live read-only
// =============================================================================
export function UnderReviewCaReview({ procurement, items, showPrices }: StateViewProps) {
  const updateM = useUpdateItemMutation();
  const transitionM = useTransitionMutation();
  const [rejectionReason, setRejectionReason] = useState("");
  const [editableItems, setEditableItems] = useState<ScmItemRow[]>(() => rowsToItems(items));

  // Central Warehouse on-hand per requested ingredient, shown next to each
  // row so admin pusat sees availability BEFORE "Setujui & Buat SJ" — the
  // ship-time strict stock check refuses the transition when Central can't
  // cover the picked quantities (issue #92 / client report: "stok gudang ada
  // 52, pas buat surat jalan tulisannya 0").
  const centralStockQ = useQuery({
    queryKey: ["scm-procurement-central-stock", procurement.id],
    queryFn: () => getCentralStockForProcurement({ data: { procurementId: procurement.id } }),
  });
  const centralStock = centralStockQ.data
    ? new Map(centralStockQ.data.map((r) => [r.ingredientId, r.available]))
    : undefined;

  useEffect(() => {
    setEditableItems(rowsToItems(items));
  }, [items]);

  const handleItemChange = (itemId: string, patch: Partial<ScmItemRow>) => {
    setEditableItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, ...patch } : it)));
  };

  const handleAcceptAndShip = async () => {
    // Save all item-level changes via updateItem, then transition.
    // Gated by `allDecided` below — the button is disabled while any
    // row is still "pending", so this loop only runs explicit decisions.
    //
    // updateItem reports domain failures as { success: false } instead of
    // throwing (e.g. "Cannot edit CA fields in state X" after the page went
    // stale). Continuing past a failed save previously left the DB at the old
    // caDecision/readyQuantity, so copyReadyToPicked shipped 0 for a row the
    // CA had approved with a quantity (client report: "stok gudang ada 52,
    // pas buat surat jalan 8 tulisannya 0"). Fail loudly instead.
    for (const it of editableItems) {
      const res = await updateM.mutateAsync({
        procurementId: procurement.id,
        itemId: it.id,
        patch: {
          caDecision: it.caDecision,
          readyQuantity: it.readyQuantity,
        },
      });
      if (!res.success) {
        toast.error(
          `Gagal menyimpan item ${it.ingredientName}: ${res.error.message}. Periksa data lalu coba lagi.`,
        );
        return;
      }
    }
    const shipRes = await transitionM.mutateAsync({
      procurementId: procurement.id,
      event: "accept-and-ship",
    });
    if (!shipRes.success) {
      // Already surfaced as a toast by useTransitionMutation; keep the handler
      // aligned with the per-item saves so the caller never sees a partial pass.
      return;
    }
  };

  // Every row must be explicitly approved or rejected before the primary
  // button activates. (ADR 0004 §1)
  const allDecided = editableItems.every(
    (it) => it.caDecision === "approved" || it.caDecision === "rejected",
  );
  const pendingCount = editableItems.filter((it) => it.caDecision === "pending").length;

  return (
    <Section>
      <div>
        <SectionHeading>Review Pengadaan</SectionHeading>
        <p className="text-sm text-muted-foreground mb-3">
          Setujui per item atau tolak seluruh pengadaan. Item yang disetujui akan dikirim; yang
          ditolak diabaikan. Pengeditan tersimpan saat Anda klik <strong>Setujui & Buat SJ</strong>.
        </p>
        <ScmItemTable
          mode="ca-review"
          items={editableItems}
          showPrices={showPrices}
          onItemChange={handleItemChange}
          disabled={updateM.isPending || transitionM.isPending}
          centralStock={centralStock}
        />
      </div>

      <SectionDivider />

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="flex-1">
          <Input
            type="text"
            placeholder="Alasan penolakan (wajib untuk Tolak Semua)"
            value={rejectionReason}
            onChange={(e) => setRejectionReason(e.target.value)}
            className="h-11 sm:h-10 text-base sm:text-sm"
          />
        </div>
        <ActionBar>
          <SuratJalanButton
            procurementId={procurement.id}
            label="Cetak SJ (Qty Kosong)"
            blankQty
            className="w-full sm:w-auto h-11 sm:h-10 sm:mr-auto"
          />
          <Button
            variant="destructive"
            className="w-full sm:w-auto h-11 sm:h-10"
            disabled={!rejectionReason || transitionM.isPending || updateM.isPending}
            onClick={() =>
              transitionM.mutate({
                procurementId: procurement.id,
                event: "reject",
                payload: { reason: rejectionReason },
              })
            }
          >
            Tolak Semua
          </Button>
          <Button
            className="w-full sm:w-auto h-11 sm:h-10"
            disabled={!allDecided || transitionM.isPending || updateM.isPending}
            onClick={handleAcceptAndShip}
            title={
              allDecided
                ? undefined
                : pendingCount === 1
                  ? "1 item belum diputuskan"
                  : `${pendingCount} item belum diputuskan`
            }
          >
            {updateM.isPending
              ? "Menyimpan..."
              : transitionM.isPending
                ? "Memproses..."
                : "Setujui & Buat SJ"}
          </Button>
        </ActionBar>
      </div>
      <AuditLogSection procurementId={procurement.id} />
    </Section>
  );
}

export function UnderReviewBaLive({ procurement, items }: StateViewProps) {
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Sedang Direview</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm text-muted-foreground">
            Admin Pusat sedang memutuskan item mana yang akan dikirim. Anda hanya bisa melihat
            progresnya.
          </p>
          <ScmItemTable mode="read-only" items={rowsToItems(items)} />
        </CardContent>
      </Card>
      <AuditLogSection procurementId={procurement.id} />
    </div>
  );
}

// =============================================================================
// Rejected — read-only
// =============================================================================
export function RejectedView({ procurement, items }: StateViewProps) {
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Pengadaan Ditolak</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm">
            Pengadaan ini ditolak saat review. <strong>Alasan:</strong>{" "}
            {procurement.rejectionReason || "-"}
          </p>
          <ScmItemTable mode="read-only" items={rowsToItems(items)} />
        </CardContent>
      </Card>
      <AuditLogSection procurementId={procurement.id} />
    </div>
  );
}

// =============================================================================
// InTransit — BA: tracking + Mark Delivered; CA: tracking + Cancel
//
// The "mark-delivered" actor moved from CA to BA in the FSM: BA is the
// one who physically receives the goods at the branch, so they're
// the one who confirms "Sudah Dikirim". CA keeps the cancel
// permission (e.g. goods lost in transit before BA can mark them
// delivered) — a destructive action paired with a reason input.
export function InTransitBaTracking({ procurement, items }: StateViewProps) {
  const transitionM = useTransitionMutation();
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Dalam Pengiriman</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm text-muted-foreground">
            Stock sedang dalam perjalanan. Tandai "Sudah Dikirim" setelah barang tiba di cabang.
          </p>
          <ScmItemTable mode="read-only" items={rowsToItems(items)} />
        </CardContent>
      </Card>
      <div className="flex flex-col sm:flex-row sm:justify-end gap-2 [&>button]:w-full sm:[&>button]:w-auto [&>button]:h-11 sm:[&>button]:h-10 [&>a]:w-full sm:[&>a]:w-auto">
        <SuratJalanButton procurementId={procurement.id} />
        <Button
          disabled={transitionM.isPending}
          onClick={() =>
            transitionM.mutate({ procurementId: procurement.id, event: "mark-delivered" })
          }
        >
          Tandai Sudah Dikirim
        </Button>
      </div>
      <AuditLogSection procurementId={procurement.id} />
    </div>
  );
}

export function InTransitCaDetail({ procurement, items }: StateViewProps) {
  const transitionM = useTransitionMutation();
  const [cancellationReason, setCancellationReason] = useState("");
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Dalam Pengiriman</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm text-muted-foreground">
            Stock sudah keluar dari gudang. Cabang akan menandai "Sudah Dikirim" setelah barang
            tiba.
          </p>
          <p className="mb-3 text-sm text-muted-foreground">
            <strong>Cetak Surat Jalan</strong> berisi Qty Kirim yang sudah dipilih. Untuk lembar
            yang Qty Kirim-nya masih kosong (diisi tangan tim yang menyiapkan barang), pakai{" "}
            <strong>Cetak SJ (Qty Kosong)</strong>.
          </p>
          <ScmItemTable mode="read-only" items={rowsToItems(items)} />
        </CardContent>
      </Card>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="flex-1">
          <Input
            type="text"
            placeholder="Alasan pembatalan (wajib untuk Batalkan)"
            value={cancellationReason}
            onChange={(e) => setCancellationReason(e.target.value)}
            className="h-11 sm:h-10 text-base sm:text-sm"
          />
        </div>
        <div className="flex flex-col sm:flex-row gap-2 w-full sm:w-auto">
          <Button
            variant="destructive"
            className="w-full sm:w-auto h-11 sm:h-10"
            disabled={!cancellationReason || transitionM.isPending}
            onClick={() =>
              transitionM.mutate({
                procurementId: procurement.id,
                event: "cancel",
                payload: { reason: cancellationReason },
              })
            }
          >
            Batalkan
          </Button>
          <div className="w-full sm:w-auto [&>button]:w-full sm:[&>button]:w-auto [&>button]:h-11 sm:[&>button]:h-10">
            <SuratJalanButton procurementId={procurement.id} label="Cetak Surat Jalan" />
          </div>
          <div className="w-full sm:w-auto [&>button]:w-full sm:[&>button]:w-auto [&>button]:h-11 sm:[&>button]:h-10">
            <SuratJalanButton
              procurementId={procurement.id}
              label="Cetak SJ (Qty Kosong)"
              blankQty
            />
          </div>
        </div>
      </div>
      <AuditLogSection procurementId={procurement.id} />
    </div>
  );
}

// =============================================================================
// Delivered — BA: receiving form; CA: waiting
// =============================================================================
export function DeliveredBaForm({ procurement, items }: StateViewProps) {
  const updateM = useUpdateItemMutation();
  const transitionM = useTransitionMutation();
  const [editableItems, setEditableItems] = useState<ScmItemRow[]>(() => rowsToItems(items));

  useEffect(() => {
    setEditableItems(rowsToItems(items));
  }, [items]);

  const handleItemChange = (itemId: string, patch: Partial<ScmItemRow>) => {
    setEditableItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, ...patch } : it)));
  };

  const handleOpenReceive = async () => {
    // Save all item-level changes via updateItem, then transition.
    for (const it of editableItems) {
      await updateM.mutateAsync({
        procurementId: procurement.id,
        itemId: it.id,
        patch: {
          // Coalesce null → undefined: untouched fields are omitted, and the
          // server keeps the existing values. Zod's .optional() rejects null.
          receivedQuantity: it.receivedQuantity ?? undefined,
          // Derive from received so the saved pair matches the row the BA
          // saw, instead of replaying a stale persisted rejection.
          rejectedQuantity: receiveQuantitiesOf(it).rejected,
          reason: it.reason ?? undefined,
          rejectionDisposition: it.rejectionDisposition ?? undefined,
        },
      });
    }
    await transitionM.mutateAsync({
      procurementId: procurement.id,
      event: "open-receive",
    });
  };

  // Jambangan-incident guard: a rejected line without a reason is almost
  // certainly an accident (cleared input), not a decision. Block the save
  // here already so it never reaches finish-receive.
  const missingReasonCount = missingRejectionReasonCount(editableItems);

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Sudah Dikirim: Mulai Penerimaan</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm text-muted-foreground">
            Periksa barang. Isi jumlah yang diterima (Ditolak dihitung otomatis dari selisih).
            Pengeditan tersimpan saat Anda klik <strong>Lanjut ke Review</strong>.
          </p>
          <ScmItemTable
            mode="ba-receive"
            items={editableItems}
            onItemChange={handleItemChange}
            disabled={updateM.isPending || transitionM.isPending}
          />
          {missingReasonCount > 0 && (
            <p className="mt-2 text-sm text-destructive">
              {missingReasonCount} barang ditolak belum diberi alasan — isi kolom Alasan sebelum
              melanjutkan.
            </p>
          )}
        </CardContent>
      </Card>
      <div className="flex flex-col sm:flex-row sm:justify-end gap-2 [&>button]:w-full sm:[&>button]:w-auto [&>button]:h-11 sm:[&>button]:h-10 [&>a]:w-full sm:[&>a]:w-auto">
        <SuratJalanButton procurementId={procurement.id} />
        <Button
          disabled={transitionM.isPending || updateM.isPending || missingReasonCount > 0}
          title={
            missingReasonCount > 0
              ? `${missingReasonCount} barang ditolak belum diberi alasan`
              : undefined
          }
          onClick={handleOpenReceive}
        >
          {updateM.isPending
            ? "Menyimpan..."
            : transitionM.isPending
              ? "Memproses..."
              : "Lanjut ke Review"}
        </Button>
      </div>
      <AuditLogSection procurementId={procurement.id} />
    </div>
  );
}

export function DeliveredCaWaiting({ procurement, items }: StateViewProps) {
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Menunggu Review Cabang</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm text-muted-foreground">
            Barang sudah sampai di cabang. Cabang akan menerima dan review.
          </p>
          <ScmItemTable mode="read-only" items={rowsToItems(items)} />
        </CardContent>
      </Card>
      <div className="flex justify-end">
        <SuratJalanButton procurementId={procurement.id} />
      </div>
      <AuditLogSection procurementId={procurement.id} />
    </div>
  );
}

// =============================================================================
// ReviewingSJ — BA: interactive (can split qty); CA: live
// =============================================================================
export function ReviewingSjBaInteractive({ procurement, items }: StateViewProps) {
  const transitionM = useTransitionMutation();
  const [editableItems, setEditableItems] = useState<ScmItemRow[]>(() => rowsToItems(items));
  const [cancellationReason, setCancellationReason] = useState("");
  const [confirmFullReject, setConfirmFullReject] = useState(false);

  useEffect(() => {
    setEditableItems(rowsToItems(items));
  }, [items]);

  const handleItemChange = (itemId: string, patch: Partial<ScmItemRow>) => {
    setEditableItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, ...patch } : it)));
  };

  const handleFinishReceive = async () => {
    // Use local state in the transition payload — no separate save step
    // (the FSM's finish-receive effect reads the values from the payload).
    await transitionM.mutateAsync({
      procurementId: procurement.id,
      event: "finish-receive",
      payload: {
        items: editableItems.map((it) => {
          // Mirrors the "Ditolak (auto)" cell; see receiveQuantitiesOf.
          const rejected = receiveQuantitiesOf(it).rejected;
          return {
            id: it.id,
            receivedQuantity: it.receivedQuantity ?? 0,
            rejectedQuantity: rejected,
            reason: it.reason ?? undefined,
            rejectionDisposition:
              rejected > 0 ? (it.rejectionDisposition ?? "Return to Source") : undefined,
          };
        }),
      },
    });
  };

  // Guard against the 2026-09-30 Jambangan incident: a BA cleared the
  // Diterima inputs (Number("") === 0) and unknowingly submitted a 100%
  // rejection. Rejected lines must state a reason, and rejecting EVERY
  // line requires an explicit confirmation click.
  const missingReasonCount = missingRejectionReasonCount(editableItems);
  const allRejected =
    editableItems.length > 0 &&
    editableItems.every((it) => receiveQuantitiesOf(it).rejected >= (it.pickedQuantity ?? 0));

  const tryFinishReceive = () => {
    if (allRejected) {
      setConfirmFullReject(true);
      return;
    }
    void handleFinishReceive();
  };

  return (
    <Section>
      <div>
        <SectionHeading>Review Penerimaan</SectionHeading>
        <p className="text-sm text-muted-foreground mb-3">
          Konfirmasi jumlah yang diterima (Ditolak dihitung otomatis). Klik{" "}
          <strong>Selesai Review</strong> untuk konfirmasi.
        </p>
        <ScmItemTable
          mode="ba-receive"
          items={editableItems}
          onItemChange={handleItemChange}
          disabled={transitionM.isPending}
        />
        {/* Same hint the Delivered step shows. Without it the disabled
            "Selesai Review" is inexplicable on a phone (the title tooltip
            never renders on touch). */}
        {missingReasonCount > 0 && (
          <p className="mt-2 text-sm text-destructive">
            {missingReasonCount} barang ditolak belum diberi alasan — isi kolom Alasan pada baris
            yang ditandai sebelum menyelesaikan review.
          </p>
        )}
      </div>

      <SectionDivider />

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="flex-1">
          <Input
            type="text"
            placeholder="Alasan pembatalan (wajib untuk Batalkan)"
            value={cancellationReason}
            onChange={(e) => setCancellationReason(e.target.value)}
            className="h-11 sm:h-10 text-base sm:text-sm"
          />
        </div>
        <ActionBar>
          <Button
            variant="destructive"
            className="w-full sm:w-auto h-11 sm:h-10"
            disabled={!cancellationReason || transitionM.isPending}
            onClick={() =>
              transitionM.mutate({
                procurementId: procurement.id,
                event: "cancel",
                payload: { reason: cancellationReason },
              })
            }
          >
            Batalkan
          </Button>
          <Button
            className="w-full sm:w-auto h-11 sm:h-10"
            disabled={transitionM.isPending || missingReasonCount > 0}
            title={
              missingReasonCount > 0
                ? `${missingReasonCount} barang ditolak belum diberi alasan`
                : undefined
            }
            onClick={tryFinishReceive}
          >
            Selesai Review
          </Button>
        </ActionBar>
      </div>
      <Modal
        open={confirmFullReject}
        onClose={() => setConfirmFullReject(false)}
        title="Tolak semua barang?"
      >
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Semua barang pada pengadaan ini akan ditandai <strong>ditolak</strong> dan dikembalikan
            ke gudang pusat. Stok tidak akan masuk ke cabang. Yakin ingin melanjutkan?
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirmFullReject(false)}>
              Periksa lagi
            </Button>
            <Button
              variant="destructive"
              disabled={transitionM.isPending}
              onClick={() => {
                setConfirmFullReject(false);
                void handleFinishReceive();
              }}
            >
              Ya, tolak semua
            </Button>
          </div>
        </div>
      </Modal>
      <AuditLogSection procurementId={procurement.id} />
    </Section>
  );
}

export function ReviewingSjCaLive({ procurement, items }: StateViewProps) {
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Sedang Direview Cabang</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm text-muted-foreground">
            Cabang sedang menerima barang. Anda hanya bisa melihat progresnya.
          </p>
          <ScmItemTable mode="read-only" items={rowsToItems(items)} />
        </CardContent>
      </Card>
      <div className="flex justify-end">
        <SuratJalanButton procurementId={procurement.id} />
      </div>
      <AuditLogSection procurementId={procurement.id} />
    </div>
  );
}

// =============================================================================
// WaitingForPayment — BA: invoice preview; CA: invoice + Mark Paid
// =============================================================================
export function WaitingForPaymentBaInvoice({
  procurement,
  items,
  invoice,
  showPrices,
}: StateViewProps) {
  const total = invoice?.totalAmount ?? 0;
  // Prefer the invoice's frozen lineItems over the live procurement items
  // so the detail page matches the print window. The procurement items
  // can drift (eg reject reversals on cancel) after the invoice snapshot
  // is taken at finish-receive time.
  const invoiceLineItems = invoice?.lineItems ?? null;
  const previewItems = invoiceLineItems
    ? invoiceLineItemsToRows(invoiceLineItems)
    : rowsToItems(items);
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Invoice: Menunggu Pembayaran</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm text-muted-foreground">
            Invoice berikut sudah diterbitkan. Silakan transfer sesuai total di bawah.
          </p>
          <ScmItemTable mode="invoice-preview" items={previewItems} showPrices={showPrices} />
          {/* ID15: the invoice total is money the branch pays — hidden from
              branch_admin along with the per-unit HPP snapshot. */}
          {showPrices && (
            <p className="mt-4 text-right text-lg font-semibold">
              Total: Rp {total.toLocaleString("id-ID")}
            </p>
          )}
        </CardContent>
      </Card>
      <div className="flex justify-end">
        <InvoiceButton procurementId={procurement.id} />
      </div>
      <AuditLogSection procurementId={procurement.id} />
    </div>
  );
}

export function WaitingForPaymentCaInvoice({
  procurement,
  items,
  invoice,
  showPrices,
}: StateViewProps) {
  const transitionM = useTransitionMutation();
  const total = invoice?.totalAmount ?? 0;
  const invoiceLineItems = invoice?.lineItems ?? null;
  const previewItems = invoiceLineItems
    ? invoiceLineItemsToRows(invoiceLineItems)
    : rowsToItems(items);
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Invoice: Tandai Pembayaran</CardTitle>
        </CardHeader>
        <CardContent>
          <ScmItemTable mode="invoice-preview" items={previewItems} showPrices={showPrices} />
          {/* ID15: the invoice total is money the branch pays — hidden from
              branch_admin along with the per-unit HPP snapshot. */}
          {showPrices && (
            <p className="mt-4 text-right text-lg font-semibold">
              Total: Rp {total.toLocaleString("id-ID")}
            </p>
          )}
        </CardContent>
      </Card>
      <div className="flex justify-end gap-2">
        <InvoiceButton procurementId={procurement.id} label="Cetak Invoice" />
        <Button
          disabled={transitionM.isPending}
          onClick={() => transitionM.mutate({ procurementId: procurement.id, event: "mark-paid" })}
        >
          Tandai Telah Dibayar
        </Button>
      </div>
      <AuditLogSection procurementId={procurement.id} />
    </div>
  );
}

// =============================================================================
// Finished — read-only "Lunas"
// =============================================================================
export function FinishedView({ procurement, items, invoice, showPrices }: StateViewProps) {
  const total = invoice?.totalAmount ?? 0;
  const invoiceLineItems = invoice?.lineItems ?? null;
  const previewItems = invoiceLineItems
    ? invoiceLineItemsToRows(invoiceLineItems)
    : rowsToItems(items);
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Lunas</CardTitle>
        </CardHeader>
        <CardContent>
          {/* ID15: total paid is money — hidden from branch_admin. */}
          {showPrices ? (
            <p className="mb-3 text-sm">
              Pengadaan ini sudah dibayar lunas. Total dibayar:{" "}
              <strong>Rp {total.toLocaleString("id-ID")}</strong>
            </p>
          ) : (
            <p className="mb-3 text-sm">Pengadaan ini sudah dibayar lunas.</p>
          )}
          <ScmItemTable mode="read-only" items={previewItems} showPrices={showPrices} />
        </CardContent>
      </Card>
      <div className="flex justify-end">
        <InvoiceButton procurementId={procurement.id} />
      </div>
      <AuditLogSection procurementId={procurement.id} />
    </div>
  );
}

// =============================================================================
// Cancelled — read-only
// =============================================================================
export function CancelledView({ procurement, items }: StateViewProps) {
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Pengadaan Dibatalkan</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-3 text-sm">
            Pengadaan ini dibatalkan. <strong>Alasan:</strong>{" "}
            {procurement.cancellationReason || "-"}
          </p>
          <ScmItemTable mode="read-only" items={rowsToItems(items)} />
        </CardContent>
      </Card>
      <AuditLogSection procurementId={procurement.id} />
    </div>
  );
}
