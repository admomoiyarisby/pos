import { createFileRoute, useNavigate, Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "#/lib/auth-context";
import { usePageTitle } from "#/hooks/usePageTitle";
import RoleGuard from "#/components/RoleGuard";
import { QuantityInput } from "#/components/QuantityInput";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { Textarea } from "#/components/ui/textarea";
import { Card, CardContent } from "#/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "#/components/ui/select";
import { Plus, Trash2, ArrowLeft } from "lucide-react";
import { createProcurement, transitionProcurement } from "#/lib/server/scm-queries";
import { getBranches } from "#/lib/server/branches";
import { getIngredients } from "#/lib/server/ingredients";
import { getStockRecommendations } from "#/lib/server/stock-recommendation";
import type { StockRecommendation } from "#/lib/server/stock-recommendation";
import { StockStatusBadge } from "#/components/inventory/StockStatusBadge";
import {
  LEAD_TIME_DAYS,
  formatDaysCover,
  formatRecommendationQuantity,
  roundRecommendation,
} from "#/lib/stock-recommendation";
import { useUnsavedDraft } from "#/hooks/useUnsavedDraft";
import { RestoreDraftBanner } from "#/components/draft/RestoreDraftBanner";
import { toast } from "sonner";

export const Route = createFileRoute("/_layout/scm-procurements/new")({
  component: NewProcurementPage,
});

type ProcurementDraftItem = {
  ingredientId: string;
  ingredientName: string;
  quantity: number;
  unitPrice: number;
  unitPriceUnit: string;
};

type ProcurementDraft = {
  items: ProcurementDraftItem[];
  notes: string;
  requestSource: string;
};

function NewProcurementPage() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const queryClient = useQueryClient();

  // branch_admin is bound to their session branch. Super Admin has no
  // branch_id, so the form has to ask which branch this procurement belongs
  // to — without this the submit handler threw locally ("User tidak terhubung
  // ke cabang") and no server call was ever logged.
  const { data: branches = [] } = useQuery({
    queryKey: ["branches"],
    queryFn: () => getBranches({ data: {} }),
    enabled: !user?.branchId,
  });
  const [selectedBranchId, setSelectedBranchId] = useState("");
  const effectiveBranchId = user?.branchId ?? (selectedBranchId || undefined);

  const { data: ingredients = [] } = useQuery({
    // Dedicated key: the plain ["ingredients"] key is used by the recipe wizard
    // and ingredient master with the FULL list; caching the excludeNasi subset
    // under it would leak into those pages.
    queryKey: ["ingredients", "procurement-new"],
    queryFn: () => getIngredients({ data: { excludeNasi: true } }),
  });

  // Safety-stock reference for the branch this request belongs to (the same
  // branch `createDraftM` submits). Super Admin without a branch cannot save,
  // so there is nothing to recommend against either.
  const { data: recommendations = [] } = useQuery({
    queryKey: ["stock-recommendations", "procurement", effectiveBranchId || "none"],
    queryFn: () => getStockRecommendations({ data: { branchId: effectiveBranchId || undefined } }),
    enabled: !!effectiveBranchId,
  });
  const recommendationByIngredient = useMemo(() => {
    const map = new Map<string, StockRecommendation>();
    for (const rec of recommendations) {
      if (rec.branchId === effectiveBranchId) map.set(rec.ingredientId, rec);
    }
    return map;
  }, [recommendations, effectiveBranchId]);

  // Local draft state. Persisted to the server on "Simpan sebagai Draft"
  // (which creates a Draft procurement and navigates to the detail page);
  // subsequent edits happen on the detail page's DraftForm. (ADR 0004 §3)
  const [selectedIngredient, setSelectedIngredient] = useState("");
  const [quantity, setQuantity] = useState(1);
  const selectedRecommendation = selectedIngredient
    ? recommendationByIngredient.get(selectedIngredient)
    : undefined;

  // ADR 0011: persist the in-progress draft so a crash / tab-close doesn't lose it.
  // Creation form -> prompt-restore (never silently re-apply a stale draft).
  const draftKey = `draft:${user?.id ?? ""}:scm-procurements/new`;
  const {
    state: draft,
    setState: setDraft,
    clear: clearDraft,
    hasPendingDraft,
    pendingDraft,
    restorePending,
    discardPending,
  } = useUnsavedDraft<ProcurementDraft>(
    draftKey,
    { items: [], notes: "", requestSource: "" },
    {
      restoreMode: "prompt",
      isDirty: (s) => s.items.length > 0 || !!s.notes || !!s.requestSource,
    },
  );
  const items = draft.items;
  const setItems = (
    next: ProcurementDraftItem[] | ((prev: ProcurementDraftItem[]) => ProcurementDraftItem[]),
  ) => setDraft((prev) => ({ ...prev, items: Array.isArray(next) ? next : next(prev.items) }));
  const notes = draft.notes;
  const setNotes = (v: string) => setDraft((prev) => ({ ...prev, notes: v }));
  const requestSource = draft.requestSource;
  const setRequestSource = (v: string) => setDraft((prev) => ({ ...prev, requestSource: v }));

  const showPrices = user?.role !== "branch_admin";

  const createDraftM = useMutation({
    mutationFn: async (variables: { branchId: string; draftItems: ProcurementDraftItem[] }) => {
      if (variables.draftItems.length === 0) throw new Error("Tambahkan minimal 1 bahan");
      if (!variables.branchId) throw new Error("Pilih cabang terlebih dahulu");
      return await createProcurement({
        data: {
          branchId: variables.branchId,
          items: variables.draftItems.map((it, idx) => ({
            ingredientId: it.ingredientId,
            quantity: it.quantity,
            sortOrder: idx,
          })),
          notes: notes || undefined,
          requestSource: requestSource || undefined,
        },
      });
    },
    onSuccess: (result) => {
      clearDraft();
      void queryClient.invalidateQueries({ queryKey: ["scm-procurements"] });
      // After a successful save, jump straight to the detail page so any
      // further edits (add/remove items, change quantities) go through
      // the DraftForm server functions rather than getting stranded in
      // local state. (ADR 0004 §3)
      void navigate({
        to: "/scm-procurements/$procurementId",
        params: { procurementId: result.id },
      });
    },
    // Without this the failure is silent: call sites discard the rejected
    // promise with `void ...mutateAsync()`, so a refused action looked
    // exactly like an unresponsive control.
    onError: (error: Error) => {
      toast.error("Gagal membuat draft Pengadaan", { description: error.message });
    },
  });

  const submitM = useMutation({
    mutationFn: async (id: string) => {
      await transitionProcurement({
        data: { procurementId: id, event: "submit", payload: {} },
      });
    },
    onSuccess: (_d, id) => {
      clearDraft();
      void queryClient.invalidateQueries({ queryKey: ["scm-procurements"] });
      void navigate({ to: "/scm-procurements/$procurementId", params: { procurementId: id } });
    },

    // Without this the failure is silent: call sites discard the rejected
    // promise with `void ...mutateAsync()`, so a refused action looked
    // exactly like an unresponsive control.
    onError: (error: Error) => {
      toast.error("Gagal mengirim Pengadaan", { description: error.message });
    },
  });

  function addItem() {
    if (!selectedIngredient || quantity <= 0) return;
    const ing = ingredients.find((i) => i.id === selectedIngredient);
    if (!ing) return;
    if (items.some((it) => it.ingredientId === ing.id)) return;
    setItems([
      ...items,
      {
        ingredientId: ing.id,
        ingredientName: ing.name,
        quantity,
        unitPrice: ing.averageCost,
        unitPriceUnit: ing.stockUnit,
      },
    ]);
    setSelectedIngredient("");
    setQuantity(1);
  }

  function removeItem(ingredientId: string) {
    setItems(items.filter((it) => it.ingredientId !== ingredientId));
  }

  /**
   * The item the operator has selected in the picker but not yet added with
   * "Tambah Bahan". Both field screenshots stopped here: the menu and quantity
   * were filled, but no row had been added, so Submit did nothing. Warn
   * explicitly instead of silently submitting or discarding that selection.
   */
  function pendingSelectedItem(): ProcurementDraftItem | null {
    if (!selectedIngredient || quantity <= 0) return null;
    const ing = ingredients.find((i) => i.id === selectedIngredient);
    if (!ing) return null;
    if (items.some((it) => it.ingredientId === ing.id)) return null;
    return {
      ingredientId: ing.id,
      ingredientName: ing.name,
      quantity,
      unitPrice: ing.averageCost,
      unitPriceUnit: ing.stockUnit,
    };
  }

  /** Refuse to save while the picker holds an item that is not in the list. */
  function warnIfPendingSelection(): boolean {
    if (!pendingSelectedItem()) return false;
    toast.warning("Bahan belum ditambahkan", {
      description:
        "Bahan yang dipilih belum masuk daftar. Klik Tambah Bahan dulu sebelum menyimpan atau submit.",
    });
    return true;
  }

  function ensureItemsExist(): boolean {
    if (items.length > 0) return true;
    toast.error("Tambahkan minimal 1 bahan");
    return false;
  }

  function handleSimpanDraft() {
    if (warnIfPendingSelection() || !ensureItemsExist()) return;
    createDraftM.mutate({
      branchId: effectiveBranchId ?? "",
      draftItems: items,
    });
  }

  function handleSubmit() {
    // Create + submit in one step. "Simpan sebagai Draft" is the path
    // for stopping mid-form; the user can submit the procurement
    // immediately if they have all the items. (ADR 0004 §3)
    if (warnIfPendingSelection() || !ensureItemsExist()) return;
    createDraftM.mutate(
      {
        branchId: effectiveBranchId ?? "",
        draftItems: items,
      },
      {
        onSuccess: (result) => {
          submitM.mutate(result.id);
        },
      },
    );
  }

  const handleRestoreDraft = () => {
    if (!pendingDraft) return;
    const validIds = new Set(ingredients.map((i) => i.id));
    const kept = pendingDraft.items.filter((it) => validIds.has(it.ingredientId));
    const dropped = pendingDraft.items.filter((it) => !validIds.has(it.ingredientId));
    if (dropped.length > 0) {
      toast.warning(
        `${dropped.length} bahan dari draft sebelumnya tidak lagi tersedia dan dihapus: ${dropped
          .map((d) => d.ingredientName)
          .join(", ")}`,
      );
    }
    restorePending({
      items: kept,
      notes: pendingDraft.notes,
      requestSource: pendingDraft.requestSource,
    });
  };

  usePageTitle(
    "Buat Pengadaan",
    "Isi item yang diminta. Simpan sebagai Draft untuk melanjutkan nanti, atau langsung Submit untuk masuk antrian review Admin Pusat.",
  );

  return (
    <RoleGuard allowedRoles={["branch_admin", "super_admin"]} deniedTo="/scm-procurements">
      <div className="space-y-4 p-4 md:p-6">
        <div className="flex justify-end">
          <Link
            to="/scm-procurements"
            search={(prev) => ({
              ...prev,
              status: undefined,
              search: undefined,
              page: prev.page,
              sortKey: prev.sortKey,
              sortDir: prev.sortDir,
            })}
          >
            <Button variant="ghost">
              <ArrowLeft className="h-4 w-4" />
              Kembali
            </Button>
          </Link>
        </div>

        {hasPendingDraft ? (
          <RestoreDraftBanner onRestore={handleRestoreDraft} onDiscard={discardPending} />
        ) : null}

        <Card>
          <CardContent className="space-y-4 pt-6">
            {!user?.branchId ? (
              <div className="space-y-2">
                <Label>Cabang Pengaju</Label>
                <Select value={effectiveBranchId} onValueChange={setSelectedBranchId}>
                  <SelectTrigger className="w-full sm:max-w-sm">
                    <SelectValue placeholder="Pilih cabang..." />
                  </SelectTrigger>
                  <SelectContent>
                    {branches.map((branch) => (
                      <SelectItem key={branch.id} value={branch.id}>
                        {branch.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  Super Admin tidak terikat satu cabang. Pilih cabang yang mengajukan pengadaan ini.
                </p>
              </div>
            ) : null}

            <div className="space-y-2">
              <Label>Item</Label>
              <div className="flex gap-2">
                <Select value={selectedIngredient} onValueChange={setSelectedIngredient}>
                  <SelectTrigger className="flex-1">
                    <SelectValue placeholder="Pilih bahan..." />
                  </SelectTrigger>
                  <SelectContent>
                    {ingredients.map((ing) => (
                      <SelectItem key={ing.id} value={ing.id}>
                        {ing.name}
                        {showPrices
                          ? ` — Rp ${ing.averageCost.toLocaleString("id-ID")}/${ing.stockUnit}`
                          : ` (${ing.stockUnit})`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <QuantityInput value={quantity} onChange={setQuantity} className="w-32" />
                <Button onClick={addItem} variant="secondary">
                  <Plus className="h-4 w-4" />
                  Tambah Bahan
                </Button>
              </div>

              {selectedIngredient ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border bg-muted/40 px-3 py-2 text-sm">
                  <StockStatusBadge
                    status={selectedRecommendation?.status ?? "no-data"}
                    leadTimeDays={selectedRecommendation?.leadTimeDays ?? LEAD_TIME_DAYS}
                  />
                  {selectedRecommendation && selectedRecommendation.status !== "no-data" ? (
                    <>
                      <span>
                        Stok:{" "}
                        <span className="font-medium">
                          {formatRecommendationQuantity(selectedRecommendation.currentStock)}{" "}
                          {selectedRecommendation.stockUnit}
                        </span>
                      </span>
                      <span className="text-muted-foreground">
                        Acuan {selectedRecommendation.leadTimeDays} hari:{" "}
                        {formatRecommendationQuantity(selectedRecommendation.targetStock)}{" "}
                        {selectedRecommendation.stockUnit}
                      </span>
                      <span className="text-muted-foreground">
                        Cover: {formatDaysCover(selectedRecommendation.daysCover)}
                      </span>
                      {selectedRecommendation.recommendedOrder > 0 ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="sm:ml-auto"
                          onClick={() =>
                            setQuantity(
                              roundRecommendation(selectedRecommendation.recommendedOrder),
                            )
                          }
                        >
                          Isi rekomendasi: +
                          {formatRecommendationQuantity(selectedRecommendation.recommendedOrder)}{" "}
                          {selectedRecommendation.stockUnit}
                        </Button>
                      ) : (
                        <span className="text-muted-foreground sm:ml-auto">
                          Stok sudah di atas acuan
                        </span>
                      )}
                    </>
                  ) : (
                    <span className="text-muted-foreground">
                      Belum ada pemakaian 3 hari terakhir — rekomendasi belum tersedia.
                    </span>
                  )}
                </div>
              ) : null}
            </div>

            {items.length > 0 ? (
              <div className="rounded-md border">
                <table className="w-full text-sm">
                  <thead className="border-b bg-muted/50">
                    <tr>
                      <th className="px-3 py-2 text-left">Bahan</th>
                      <th className="px-3 py-2 text-right">Jumlah</th>
                      <th className="px-3 py-2 text-left">Satuan</th>
                      {showPrices && <th className="px-3 py-2 text-right">Harga</th>}
                      {showPrices && <th className="px-3 py-2 text-right">Subtotal</th>}
                      <th className="w-12"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((it) => (
                      <tr key={it.ingredientId} className="border-b">
                        <td className="px-3 py-2">{it.ingredientName}</td>
                        <td className="px-3 py-2 text-right font-mono">{it.quantity}</td>
                        <td className="px-3 py-2 text-muted-foreground">{it.unitPriceUnit}</td>
                        {showPrices && (
                          <td className="px-3 py-2 text-right font-mono text-muted-foreground">
                            Rp {it.unitPrice.toLocaleString("id-ID")}/{it.unitPriceUnit}
                          </td>
                        )}
                        {showPrices && (
                          <td className="px-3 py-2 text-right font-mono">
                            Rp {(it.quantity * it.unitPrice).toLocaleString("id-ID")}
                          </td>
                        )}
                        <td className="px-3 py-2">
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={`Hapus ${it.ingredientName} dari daftar`}
                            onClick={() => removeItem(it.ingredientId)}
                          >
                            <Trash2 className="h-4 w-4 text-destructive" />
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    {showPrices && (
                      <tr className="border-t-2 bg-muted/30 font-semibold">
                        <td colSpan={4} className="px-3 py-2 text-right">
                          Total:
                        </td>
                        <td className="px-3 py-2 text-right font-mono">
                          Rp{" "}
                          {items
                            .reduce((sum, it) => sum + it.quantity * it.unitPrice, 0)
                            .toLocaleString("id-ID")}
                        </td>
                        <td></td>
                      </tr>
                    )}
                  </tfoot>
                </table>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                Belum ada bahan di daftar. Pilih bahan dan jumlah, lalu klik{" "}
                <span className="font-medium">Tambah Bahan</span>. Menyimpan atau submit akan
                mengingatkan jika bahan yang dipilih belum ditambahkan.
              </p>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Keterangan (opsional)</Label>
                <Input
                  placeholder="mis. WhatsApp, Telepon, Walk-in"
                  value={requestSource}
                  onChange={(e) => setRequestSource(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label>Catatan (opsional)</Label>
                <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
              </div>
            </div>

            <div className="flex flex-wrap justify-end gap-2">
              <Link
                to="/scm-procurements"
                search={(prev) => ({
                  ...prev,
                  status: undefined,
                  search: undefined,
                  page: prev.page,
                  sortKey: prev.sortKey,
                  sortDir: prev.sortDir,
                })}
              >
                <Button variant="ghost">Batalkan</Button>
              </Link>
              <Button
                variant="outline"
                onClick={handleSimpanDraft}
                disabled={
                  !effectiveBranchId ||
                  (!items.length && !selectedIngredient) ||
                  createDraftM.isPending ||
                  createDraftM.isSuccess
                }
              >
                {createDraftM.isPending
                  ? "Menyimpan..."
                  : createDraftM.isSuccess
                    ? "Tersimpan sebagai Draft. Klik Submit untuk mengirim."
                    : "Simpan sebagai Draft"}
              </Button>
              <Button
                onClick={handleSubmit}
                disabled={
                  !effectiveBranchId ||
                  (!items.length && !selectedIngredient) ||
                  createDraftM.isPending ||
                  submitM.isPending
                }
              >
                {submitM.isPending ? "Mengirim..." : "Submit Pengadaan"}
              </Button>
            </div>

            {createDraftM.isError ? (
              <p className="text-sm text-destructive">
                {createDraftM.error instanceof Error
                  ? createDraftM.error.message
                  : String(createDraftM.error)}
              </p>
            ) : null}
            {submitM.isError ? (
              <p className="text-sm text-destructive">
                {submitM.error instanceof Error ? submitM.error.message : String(submitM.error)}
              </p>
            ) : null}
          </CardContent>
        </Card>
      </div>
    </RoleGuard>
  );
}
