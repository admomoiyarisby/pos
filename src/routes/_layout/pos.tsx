import { createFileRoute } from "@tanstack/react-router";
import { ORDER_CHANNEL_VALUES } from "#/db/schema";
import { useState, useMemo, useCallback, useEffect, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "#/lib/auth-context";
import RoleGuard from "#/components/RoleGuard";
import MoneyInput from "#/components/MoneyInput";
import Modal from "#/components/ui/Modal";
import {
  getPosMenu,
  createOrder,
  getShiftStatus,
  openShift,
  takeOverShift,
  closeShift,
  adjustCashFloat,
  getOrders,
  countOrders,
  voidOrder,
  requestReprint,
  getOrderWithItems,
  createCancelRequest,
  consumePrintRequest,
  getActiveRequestsForOrders,
  checkDuplicateOrders,
} from "#/lib/server/pos";
import { getBrands } from "#/lib/server/brands";
import { deriveOrderActionState } from "#/lib/order-action-state";
import { getBranches } from "#/lib/server/branches";
import { getVouchers } from "#/lib/server/vouchers";
import { getInventory } from "#/lib/server/inventory";
import { getCategories } from "#/lib/server/categories";
import {
  ShoppingCart,
  Plus,
  Minus,
  X,
  TicketPercent,
  Percent,
  AlertCircle,
  History,
  UtensilsCrossed,
  Receipt,
  Printer,
  Store,
  Clock3,
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import { usePageTitle } from "#/hooks/usePageTitle";
import { toast } from "sonner";

import type { CartModifier, CartItem, MenuItem, Voucher, OrderResult } from "#/lib/pos-types";
import { printReceipt, printBill, printChecker } from "#/lib/pos-print";
import { requestLoopbackAccess } from "#/lib/print-bridge";
import {
  activeRequestsPollMs,
  getStockQuantity,
  resolveAppliedVoucher,
  shortOrderId,
} from "#/lib/pos-utils";
import type { ActiveRequestRow } from "#/lib/pos-utils";

import MenuGrid from "#/components/pos/MenuGrid";
import CartSidebar from "#/components/pos/CartSidebar";
import OrderHistory from "#/components/pos/OrderHistory";
import OrderItemsTray from "#/components/pos/OrderItemsTray";
import HistoryDateFilter, { isoDateDaysAgo } from "#/components/pos/HistoryDateFilter";
import HistoryPagination from "#/components/pos/HistoryPagination";
import { default as SuccessModal } from "#/components/pos/SuccessModal";
import { default as ModifierModalComp } from "#/components/pos/ModifierModal";
import DuplicateOrderModal from "#/components/pos/DuplicateOrderModal";
import type { DuplicateOrderMatch } from "#/lib/duplicate-order";
import { ORDER_CHANNEL_OPTIONS, channelLabel } from "#/lib/order-channels";

// Number of orders fetched per history page; the server also enforces its own
// default limit but honors this via the limit/page params.
const HISTORY_PAGE_SIZE = 20;

export const Route = createFileRoute("/_layout/pos")({
  component: PosPage,
  loader: async () => {
    const [brandsData, branchesData, vouchersData, categoriesData] = await Promise.all([
      getBrands({ data: {} }),
      getBranches({ data: {} }),
      getVouchers({ data: { activeOnly: true } }),
      // Category tabs come from the categories table (single source of truth,
      // same as the recipe wizard); the legacy enum codes order the tabs and
      // the DB names label them.
      getCategories({}),
    ]);
    return {
      brands: brandsData,
      branches: branchesData,
      vouchers: vouchersData,
      categories: categoriesData,
    };
  },
});

// printReceipt, printBill, and getStockQuantity are now imported from #/lib/pos-print and #/lib/pos-utils

function PosPage() {
  usePageTitle("POS", "Titik Penjualan");

  let user = useAuth().user;
  let loaderData = Route.useLoaderData();
  let brands = loaderData.brands;
  let allBranches = loaderData.branches;
  let allVouchers = loaderData.vouchers;
  let dbCategories = loaderData.categories;
  let queryClient = useQueryClient();

  // Category display hierarchy for the POS — controls both the filter tabs and
  // the menu-grid section order (MenuGrid follows the tab order). Makanan and
  // Minuman always lead, Add-Ons is second-to-last and Jatah Makan Staff last;
  // any category not pinned here falls in the middle, alphabetically.
  const CATEGORY_PRIORITY = new Map<string, number>([
    ["makanan", 0],
    ["minuman", 1],
    ["add_ons", 100],
    ["jatah_makan_staff", 101],
  ]);
  const CATEGORY_MIDDLE_RANK = 50;

  // Build the category tabs from ALL categories table rows (keyed by category
  // id), with an "all categories" tab prepended. Filtering runs on
  // recipes.category_id, so non-enum categories like "Jatah Makan Staff" work.
  let categories = [
    { key: "", label: "Semua" },
    ...[...dbCategories]
      .sort(function (a, b) {
        const ra = CATEGORY_PRIORITY.get(a.code) ?? CATEGORY_MIDDLE_RANK;
        const rb = CATEGORY_PRIORITY.get(b.code) ?? CATEGORY_MIDDLE_RANK;
        if (ra !== rb) return ra - rb;
        return a.name.localeCompare(b.name);
      })
      .map(function (c) {
        return { key: c.id, label: c.name };
      }),
  ];

  let isAdmin = user?.role === "super_admin" || user?.role === "admin_pusat";
  let isAreaManager = user?.role === "area_manager";
  let canBypassShift = user?.role === "super_admin";
  let userBranch = allBranches.find(function (b) {
    return b.id === user?.branchId;
  });

  // Branch choices: central roles (super_admin / admin_pusat) get every
  // branch; area managers only the branches under their supervision;
  // branch admins are fixed to their own branch.
  let visibleBranches = isAdmin
    ? allBranches
    : isAreaManager
      ? allBranches.filter(function (b) {
          return (user?.assignedBranches ?? []).includes(b.id);
        })
      : allBranches.filter(function (b) {
          return b.id === user?.branchId;
        });

  let _a = useState(user?.branchId ?? visibleBranches[0]?.id ?? "");
  let activeBranchId = _a[0];
  let setActiveBranchId = _a[1];
  let _b = useState("");
  let selectedBrandId = _b[0];
  let setSelectedBrandId = _b[1];
  let _c = useState("");
  let selectedCategory = _c[0];
  let setSelectedCategory = _c[1];
  let _d = useState("");
  let searchQuery = _d[0];
  let setSearchQuery = _d[1];
  let _e = useState<CartItem[]>([]);
  let cart = _e[0];
  let setCart = _e[1];
  let _f = useState<(typeof ORDER_CHANNEL_VALUES)[number]>("Dine-in");
  let channel = _f[0];
  let setChannel = _f[1];
  let _g = useState("");
  let customerName = _g[0];
  let setCustomerName = _g[1];
  let _h = useState("");
  let orderCode = _h[0];
  let setOrderCode = _h[1];
  let _i = useState("");
  let orderNotes = _i[0];
  let setOrderNotes = _i[1];
  let _j = useState("Cash");
  let paymentMethod = _j[0];
  let setPaymentMethod = _j[1];
  let _k = useState<Voucher | null>(null);
  let selectedVoucher = _k[0];
  let setSelectedVoucher = _k[1];
  let _l = useState(false);
  let ppnEnabled = _l[0];
  let setPpnEnabled = _l[1];
  let _m = useState<string | null>(null);
  let checkoutError = _m[0];
  let setCheckoutError = _m[1];
  let _n = useState<OrderResult | null>(null);
  let successOrder = _n[0];
  let setSuccessOrder = _n[1];
  let _o = useState<string | null>(null);
  let stockError = _o[0];
  let setStockError = _o[1];
  let _p = useState(false);
  let confirmPaymentModal = _p[0];
  let setConfirmPaymentModal = _p[1];
  let _dup = useState<{ blocking: boolean; matches: DuplicateOrderMatch[] } | null>(null);
  let duplicateWarning = _dup[0];
  let setDuplicateWarning = _dup[1];
  let _dupPending = useState(false);
  let duplicateCheckPending = _dupPending[0];
  let setDuplicateCheckPending = _dupPending[1];
  // Mutation `isPending` only updates after a render; this ref closes the
  // same-frame window in which a double tap could submit twice.
  let submitLock = useRef(false);

  let _q = useState<{
    item: MenuItem;
    selectedModifiers: CartModifier[];
    itemNotes: string;
  } | null>(null);
  let modifierModal = _q[0];
  let setModifierModal = _q[1];

  let _r = useState<"open" | "close" | "takeover" | "adjust-cash" | null>(null);
  let shiftModal = _r[0];
  let setShiftModal = _r[1];
  let _s = useState("");
  let actualCash = _s[0];
  let setActualCash = _s[1];
  let _s2 = useState("");
  let cashFloat = _s2[0];
  let setCashFloat = _s2[1];
  let _s3 = useState("");
  let cashAdjustAmount = _s3[0];
  let setCashAdjustAmount = _s3[1];
  let _s4 = useState<"add" | "drop">("add");
  let cashAdjustMode = _s4[0];
  let setCashAdjustMode = _s4[1];
  let _s5 = useState("");
  let cashAdjustReason = _s5[0];
  let setCashAdjustReason = _s5[1];
  let _s6 = useState(false);
  let printerAccessPending = _s6[0];
  let setPrinterAccessPending = _s6[1];
  let _u = useState<{
    orderId: string;
    reason: string;
    mode?: "direct" | "request";
  } | null>(null);
  let voidModal = _u[0];
  let setVoidModal = _u[1];
  let _v = useState(false);
  let mobileCartOpen = _v[0];
  let setMobileCartOpen = _v[1];
  let _w = useState<"menu" | "cart" | "history">("menu");
  let mobileTab = _w[0];
  let setMobileTab = _w[1];
  let _x = useState<string | null>(null);
  let expandedOrderId = _x[0];
  let setExpandedOrderId = _x[1];
  // History date range — defaults to today so the list stays uncluttered;
  // both ends are filled explicitly so Sampai never looks unbounded.
  // Both the desktop sidebar and the mobile history tab share it.
  let _y = useState(isoDateDaysAgo(0));
  let orderDateFrom = _y[0];
  let setOrderDateFrom = _y[1];
  let _z = useState(isoDateDaysAgo(0));
  let orderDateTo = _z[0];
  let setOrderDateTo = _z[1];
  // History channel filter — "" means all channels; filters server-side so
  // pagination stays consistent.
  // Narrowed to the enum union because the select below is a fixed option list:
  // every value it can produce is a valid channel, and `getOrders`/`countOrders`
  // type `channel` as that union (`OrderFilters`). An empty string means "all
  // channels", hence the `|| undefined` at each call site.
  let orderChannelFilterState = useState<(typeof ORDER_CHANNEL_VALUES)[number] | "">("");
  let orderChannelFilter = orderChannelFilterState[0];
  let setOrderChannelFilter = orderChannelFilterState[1];
  // History page index (0-based, newest first). Reset whenever the branch or
  // date range changes so the user always lands back at the newest page.
  let historyPageState = useState(0);
  let historyPage = historyPageState[0];
  let setHistoryPage = historyPageState[1];
  // PB1 rate from branch config
  let pb1Rate = 11;
  let activeBranch = allBranches.find(function (b) {
    return b.id === activeBranchId;
  });
  if (activeBranch) {
    pb1Rate = activeBranch.pb1Rate;
  }

  // History follows the branch picker, for every role. Passing the active
  // branch is what makes "choose Omoiyari Jambangan" actually show Jambangan's
  // orders: the server only applies privilege scoping (branch admins pinned to
  // their own branch, area managers to their assignments) on top of the
  // requested branch, so a central user with no branchId got every branch's
  // rows and the selector looked broken. The server bound still wins where the
  // requested branch is not allowed.
  let hasHistoryDateFilter = !!orderDateFrom || !!orderDateTo;
  let ordersResult = useQuery({
    queryKey: [
      "pos-recent-orders",
      activeBranchId,
      user?.role,
      orderDateFrom,
      orderDateTo,
      orderChannelFilter,
      historyPage,
    ],
    queryFn: function () {
      return getOrders({
        data: {
          branchId: activeBranchId || undefined,
          dateFrom: orderDateFrom || undefined,
          dateTo: orderDateTo || undefined,
          channel: orderChannelFilter || undefined,
          limit: HISTORY_PAGE_SIZE,
          page: historyPage,
        },
      });
    },
    enabled: !!activeBranchId,
    retry: 1,
  });
  let recentOrders = ordersResult.data || [];

  // Total orders matching the same filters, counted server-side without the
  // page bound. The list itself is paged, so `recentOrders.length` is only the
  // rows on this page — rendering it as a count made the badge read a flat "20"
  // on any busy branch. This is the real number behind the current filter.
  let ordersTotalResult = useQuery({
    queryKey: [
      "pos-orders-total",
      activeBranchId,
      user?.role,
      orderDateFrom,
      orderDateTo,
      orderChannelFilter,
    ],
    queryFn: function () {
      return countOrders({
        data: {
          branchId: activeBranchId || undefined,
          dateFrom: orderDateFrom || undefined,
          dateTo: orderDateTo || undefined,
          channel: orderChannelFilter || undefined,
        },
      });
    },
    enabled: !!activeBranchId,
    retry: 1,
  });
  // Null while loading or on error: callers fall back to page-derived wording
  // rather than flashing a wrong total.
  let ordersTotal = ordersTotalResult.data ?? null;
  let totalHistoryPages =
    ordersTotal === null ? null : Math.max(1, Math.ceil(ordersTotal / HISTORY_PAGE_SIZE));
  // Older rows exist when the rows past this page haven't all been fetched.
  // Exact when the total is known; otherwise a full page is the best signal.
  let hasMoreOrders =
    ordersTotal === null
      ? (ordersResult.data ?? []).length === HISTORY_PAGE_SIZE
      : (historyPage + 1) * HISTORY_PAGE_SIZE < ordersTotal;
  // Badge value: the true total when known, otherwise this page's rows. Capped
  // at 99+ so a week of orders can't stretch the pill out of the tab bar.
  let historyBadgeCount =
    (ordersTotal ?? recentOrders.length) > 99 ? "99+" : String(ordersTotal ?? recentOrders.length);

  // When the list spans more than one branch (super_admin / area_manager),
  // label each row with its branch so the transactions are easy to tell
  // apart. Single-branch users (branch_admin) already see it in the header.
  let historySpansMultipleBranches =
    new Set(
      recentOrders.map(function (o) {
        return o.branchId;
      }),
    ).size > 1;

  // ─── Active Requests (print / cancel) polling ───
  let orderIds = recentOrders.map(function (o) {
    return o.id;
  });
  let activeRequestsResult = useQuery({
    queryKey: ["active-requests", orderIds],
    queryFn: function () {
      return getActiveRequestsForOrders({ data: { orderIds: orderIds } });
    },
    enabled: orderIds.length > 0,
    // Fast only while an approval is actually outstanding. Reading the query's
    // own data (rather than a value captured at setup) means the cadence drops
    // the moment the last request is consumed, not one render later.
    refetchInterval: function (query) {
      // SAFETY: `query` is this query — the callback React Query passes to
      // refetchInterval is typed against the query's own unknown data, but the
      // only queryFn feeding this key is `getActiveRequestsForOrders`, whose
      // result is `ActiveRequestRow[]`. Reading a stale value can only make the
      // cadence wrong for one tick, never miscast a shape at runtime.
      return activeRequestsPollMs(query.state.data as ActiveRequestRow[] | undefined);
    },
  });
  let activeRequestsData = activeRequestsResult.data ?? [];

  // Convert array to a record keyed by orderId for O(1) lookup
  let activeRequestsMap: Record<string, ActiveRequestRow> = {};
  for (let i = 0; i < activeRequestsData.length; i++) {
    let r = activeRequestsData[i];
    activeRequestsMap[r.orderId] = r;
  }

  // Server tracks consumed approvals — no client-side state needed

  // Fetch and print an approved reprint order
  async function printApprovedOrder(orderId: string) {
    // A reprint fetches the order first; fire the localhost probe inside the
    // tap so Chrome can still show its permission prompt.
    void requestLoopbackAccess();
    const orderData = await getOrderWithItems({ data: { id: orderId } });
    if (!orderData) return;

    const branch = allBranches.find((b: any) => b.id === orderData.branchId);
    const branchName = branch?.name ?? "Cabang";

    const cartItems: CartItem[] = orderData.items.map((item: any) => ({
      recipeId: item.recipeId,
      brandId: undefined,
      name: item.recipeName ?? item.recipeId,
      price: item.price,
      quantity: item.quantity,
      modifiers: (item.modifiers ?? []).map((m: any) => ({
        groupId: m.modifierGroupId ?? "",
        modifierId: m.modifierId ?? "",
        name: m.modifierName ?? "",
        price: m.price ?? 0,
        isExclusion: m.isExclusion ?? false,
      })),
      notes: item.notes ?? "",
    }));

    const printOrder: OrderResult = {
      id: orderData.id,
      branchId: orderData.branchId,
      channel: orderData.channel,
      subtotal: orderData.subtotal,
      taxAmount: orderData.taxAmount ?? 0,
      totalAmount: orderData.totalAmount,
      totalCogs: orderData.totalCogs ?? 0,
      orderCode: orderData.orderCode,
      customerName: orderData.customerName,
      paymentMethod: orderData.paymentMethod,
      voucherCode: orderData.voucherCode,
      voucherDiscount: orderData.voucherDiscount,
      status: orderData.status,
      voidReason: orderData.voidReason,
      notes: orderData.notes,
      shiftId: orderData.shiftId,
      createdAt: orderData.createdAt,
      completedAt: orderData.completedAt,
    };

    void printReceipt({
      order: printOrder,
      cartItems: cartItems,
      branchName: branchName,
      branchAddress: branch?.location,
      branchPhone: branch?.phone,
    });
  }

  let menuResult = useQuery({
    queryKey: ["pos-menu", activeBranchId, selectedBrandId, selectedCategory, searchQuery],
    queryFn: function () {
      return getPosMenu({
        data: {
          branchId: activeBranchId || undefined,
          brandId: selectedBrandId || undefined,
          categoryId: selectedCategory || undefined,
          search: searchQuery || undefined,
        },
      });
    },
    retry: 1,
  });
  let menuItems = menuResult.data || [];

  let shiftResult = useQuery({
    queryKey: ["shift", activeBranchId, user?.id],
    queryFn: function () {
      return getShiftStatus({ data: { branchId: activeBranchId, userId: user?.id ?? "" } });
    },
    enabled: !!activeBranchId && !!user?.id,
  });
  let activeShift = shiftResult.data;

  // Availability must read the branch's real stock, not its catalog: the
  // `isBranchVisible` flag decides which items an outlet counts, so filtering
  // on it here once turned a stocked ingredient into a HABIS menu card while
  // the Kartu Stok still showed the balance. `includeNonCatalog` is the same
  // override the waste modal uses; limit 1000 covers every BOM ingredient
  // (the 50-row default silently hides items and reads as 0 stock).
  //
  // The key carries "pos" because purchase-requisitions fetches ["inventory",
  // branchId] with different args — the same key would serve its catalog-scoped
  // page out of this cache and put the flag back in the way.
  let invResult = useQuery({
    queryKey: ["inventory", "pos", activeBranchId],
    queryFn: function () {
      return getInventory({
        data: { branchId: activeBranchId, limit: 1000, includeNonCatalog: true },
      });
    },
    enabled: !!activeBranchId,
  });
  let branchInventory = invResult.data?.data ?? [];

  let createOrderMutation = useMutation({
    mutationFn: createOrder,
    onSuccess: function (order) {
      // SAFETY: createOrder returns the created order row, which carries every
      // OrderResult field (channel enum widens to string).
      setSuccessOrder(order as OrderResult);
      setMobileCartOpen(false);
      setHistoryPage(0);
      void queryClient.invalidateQueries({ queryKey: ["pos-recent-orders"] });
      void queryClient.invalidateQueries({ queryKey: ["inventory"] });
    },
    onError: function (error) {
      setCheckoutError(
        error instanceof Error
          ? error.message
          : "Transaksi gagal. Keranjang tetap tersimpan — coba lagi atau mulai transaksi baru.",
      );
    },
  });

  // Keyboard shortcuts for POS speed
  //
  // FEATURE FLAG: Number-key shortcuts (1–9) are disabled because they fire
  // even when focus is inside the search box or other inputs, causing unintended
  // add-to-cart actions while typing. The flag is here for a future harness
  // that will properly guard all keyboard shortcuts.
  //
  // To re-enable: set to true. Long-term fix: add an input-focus guard
  // (matching the Enter-key guard) and remove this flag.
  const ENABLE_POS_NUMBER_KEYS = false;

  useEffect(
    function () {
      function handleKeyDown(e: KeyboardEvent) {
        // Only active when no modal is open
        if (
          modifierModal ||
          voidModal ||
          shiftModal ||
          successOrder ||
          confirmPaymentModal ||
          duplicateWarning
        )
          return;

        // Escape clears cart
        if (e.key === "Escape" && cart.length > 0 && !mobileCartOpen) {
          e.preventDefault();
          setCart([]);
          setCheckoutError(null);
          setStockError(null);
          return;
        }

        // Enter to checkout
        if (
          e.key === "Enter" &&
          cart.length > 0 &&
          (activeShift || canBypassShift) &&
          !createOrderMutation.isPending
        ) {
          // Don't intercept if focus is in an input
          // SAFETY: keyboard events on the page originate from a DOM element;
          // non-Element targets simply don't match the tag checks below.
          var target = e.target as HTMLElement;
          if (
            target &&
            (target.tagName === "INPUT" ||
              target.tagName === "TEXTAREA" ||
              target.tagName === "SELECT")
          )
            return;
          e.preventDefault();
          setConfirmPaymentModal(true);
          return;
        }

        // Forward slash focuses search
        if (e.key === "/" && !mobileCartOpen) {
          e.preventDefault();
          var searchInput = document.querySelector<HTMLInputElement>(
            'input[placeholder*="Cari menu"]',
          );
          if (searchInput) searchInput.focus();
        }

        // Number keys 1-9 map to first 9 visible menu items
        // (disabled via feature flag — see ENABLE_POS_NUMBER_KEYS)
        if (ENABLE_POS_NUMBER_KEYS) {
          var digit = parseInt(e.key);
          if (digit >= 1 && digit <= 9 && !mobileCartOpen) {
            var visibleItems = menuItems.filter(function (item) {
              return (
                item.ingredientIds.length === 0 ||
                getStockQuantity(item, branchInventory) >
                  cart
                    .filter(function (c) {
                      return c.recipeId === item.id;
                    })
                    .reduce(function (s, c) {
                      return s + c.quantity;
                    }, 0)
              );
            });
            if (digit <= visibleItems.length) {
              e.preventDefault();
              handleAddToCart(visibleItems[digit - 1]);
            }
          }
        }
      }

      document.addEventListener("keydown", handleKeyDown);
      return function () {
        document.removeEventListener("keydown", handleKeyDown);
      };
    },
    [
      modifierModal,
      voidModal,
      shiftModal,
      successOrder,
      confirmPaymentModal,
      duplicateWarning,
      mobileCartOpen,
      cart,
      activeShift,
      canBypassShift,
      createOrderMutation.isPending,
      menuItems,
      branchInventory,
    ],
  );

  let openShiftMutation = useMutation({
    mutationFn: openShift,
    onSuccess: async function () {
      await queryClient.invalidateQueries({ queryKey: ["shift"] });
      setShiftModal(null);
      setCashFloat("");
    },
    onError: function (err) {
      // Surface guard failures (e.g. a shift is already open at this branch)
      // — previously the modal just stayed open with no feedback.
      toast.error("Gagal membuka shift", {
        description: err instanceof Error ? err.message : "Terjadi kesalahan",
      });
    },
  });

  let closeShiftMutation = useMutation({
    mutationFn: closeShift,
    onSuccess: function () {
      void queryClient.invalidateQueries({ queryKey: ["shift"] });
      setShiftModal(null);
      setActualCash("");
    },
    onError: function (err) {
      toast.error("Gagal menutup shift", {
        description: err instanceof Error ? err.message : "Terjadi kesalahan",
      });
    },
  });

  let adjustCashFloatMutation = useMutation({
    mutationFn: adjustCashFloat,
    onSuccess: function () {
      void queryClient.invalidateQueries({ queryKey: ["shift"] });
      setShiftModal(null);
      setCashAdjustAmount("");
      setCashAdjustReason("");
      toast.success("Uang kas disesuaikan");
    },
    onError: function (err) {
      toast.error("Gagal menyesuaikan uang kas", {
        description: err instanceof Error ? err.message : "Terjadi kesalahan",
      });
    },
  });

  let takeOverShiftMutation = useMutation({
    mutationFn: takeOverShift,
    onSuccess: function () {
      void queryClient.invalidateQueries({ queryKey: ["shift"] });
      setShiftModal(null);
    },
    onError: function (err) {
      setCheckoutError(err instanceof Error ? err.message : "Gagal mengambil alih shift");
    },
  });

  let voidOrderMutation = useMutation({
    mutationFn: voidOrder,
    onSuccess: function () {
      void queryClient.invalidateQueries({ queryKey: ["pos-recent-orders"] });
      void queryClient.invalidateQueries({ queryKey: ["inventory"] });
      setVoidModal(null);
    },
  });

  let cancelRequestMutation = useMutation({
    mutationFn: createCancelRequest,
    onSuccess: function () {
      void queryClient.invalidateQueries({ queryKey: ["pos-recent-orders"] });
      void queryClient.invalidateQueries({ queryKey: ["active-requests"] });
      setVoidModal(null);
      setCheckoutError(null);
    },
    onError: function (err) {
      setCheckoutError(
        err instanceof Error ? err.message : "Gagal mengajukan permintaan pembatalan",
      );
    },
  });

  let cartTotal = cart.reduce(function (sum, item) {
    return sum + item.price * item.quantity;
  }, 0);
  let cartCount = cart.reduce(function (sum, item) {
    return sum + item.quantity;
  }, 0);

  // Re-resolved every render because eligibility depends on the cart total —
  // see resolveAppliedVoucher. Reading `appliedVoucher` (never the raw
  // `selectedVoucher`) is what guarantees the pill, the Diskon line, and the
  // submitted voucherCode all reflect the same decision.
  let appliedVoucher = useMemo(
    function () {
      return resolveAppliedVoucher(selectedVoucher, cartTotal);
    },
    [selectedVoucher, cartTotal],
  );

  let voucherDiscount = appliedVoucher?.discount ?? 0;

  let subtotalAfterDiscount = Math.max(0, cartTotal - voucherDiscount);

  let taxAmount = useMemo(
    function () {
      if (!ppnEnabled || pb1Rate === 0) return 0;
      return Math.round(subtotalAfterDiscount * (pb1Rate / 100));
    },
    [ppnEnabled, pb1Rate, subtotalAfterDiscount],
  );

  let finalTotal = subtotalAfterDiscount + taxAmount;
  let isDineIn = channel === "Dine-in";
  let isCashChannel = channel === "Dine-in" || channel === "Perlengkapan";

  // Auto-select Online Payment for online channels only (Cash and Perlengkapan use Cash)
  useEffect(
    function () {
      if (!isCashChannel && paymentMethod !== "Online Payment") {
        setPaymentMethod("Online Payment");
      } else if (isCashChannel && paymentMethod === "Online Payment") {
        setPaymentMethod("Cash");
      }
    },
    [channel],
  );

  let resetForm = useCallback(function () {
    setCart([]);
    setCustomerName("");
    setOrderCode("");
    setOrderNotes("");
    setSelectedVoucher(null);
    setPpnEnabled(false);
    setPaymentMethod("Cash");
    setChannel("Dine-in");
    setSelectedBrandId("");
    setSelectedCategory("");
    setSearchQuery("");
    setCheckoutError(null);
    setStockError(null);
  }, []);

  function handleAddToCart(item: MenuItem) {
    setCheckoutError(null);
    setStockError(null);

    let availableServings = getStockQuantity(item, branchInventory);
    let inCart = cart
      .filter(function (c) {
        return c.recipeId === item.id;
      })
      .reduce(function (sum, c) {
        return sum + c.quantity;
      }, 0);
    if (availableServings <= inCart) {
      setStockError("Stok tidak mencukupi untuk " + item.name);
      return;
    }

    if (item.modifierGroups.length > 0) {
      let defaults: CartModifier[] = [];
      for (let g = 0; g < item.modifierGroups.length; g++) {
        let grp = item.modifierGroups[g];
        if ((grp.minSelection ?? 0) > 0 && grp.modifiers.length > 0) {
          let first = grp.modifiers[0];
          defaults.push({
            groupId: grp.modifierGroupId,
            modifierId: first.id,
            name: first.name,
            price: first.price ?? 0,
            isExclusion: first.isExclusion,
          });
        }
      }
      setModifierModal({ item: item, selectedModifiers: defaults, itemNotes: "" });
    } else {
      addItemToCart(item, [], "");
    }
  }

  function addItemToCart(item: MenuItem, modifiers: CartItem["modifiers"], itemNotes: string) {
    let modPrice = modifiers.reduce(function (sum, m) {
      return sum + m.price;
    }, 0);
    let existingIdx = cart.findIndex(function (c) {
      return (
        c.recipeId === item.id &&
        c.notes === itemNotes &&
        JSON.stringify(
          c.modifiers
            .map(function (m) {
              return m.modifierId;
            })
            .sort(),
        ) ===
          JSON.stringify(
            modifiers
              .map(function (m) {
                return m.modifierId;
              })
              .sort(),
          )
      );
    });

    if (existingIdx >= 0) {
      let updated = cart.slice();
      updated[existingIdx].quantity += 1;
      setCart(updated);
    } else {
      // Staff meals display as Rp 0 but HPP is still calculated
      const displayPrice = item.isStaffMeal ? 0 : item.basePrice + modPrice;

      setCart(
        cart.concat([
          {
            recipeId: item.id,
            brandId: item.brands[0]?.id ?? undefined,
            name: item.name,
            price: displayPrice,
            quantity: 1,
            modifiers: modifiers,
            notes: itemNotes,
          },
        ]),
      );
    }
    setModifierModal(null);
  }

  function updateQty(idx: number, delta: number) {
    setCheckoutError(null);
    let updated = cart.slice();
    updated[idx].quantity = Math.max(1, updated[idx].quantity + delta);
    setCart(updated);
  }

  function removeItem(idx: number) {
    setCheckoutError(null);
    setCart(
      cart.filter(function (_, i) {
        return i !== idx;
      }),
    );
  }

  function toggleVoucher(v: Voucher) {
    setCheckoutError(null);
    setSelectedVoucher(function (prev) {
      return prev?.id === v.id ? null : v;
    });
  }

  // Wrappers for component callbacks
  function handleSearchChange(q: string) {
    setSearchQuery(q);
    setCheckoutError(null);
  }
  function handleCategoryChange(c: string) {
    setSelectedCategory(c);
    setCheckoutError(null);
  }
  function handleBrandChange(b: string) {
    setSelectedBrandId(b);
    setCheckoutError(null);
  }
  function handlePaymentMethodChange(m: string) {
    setPaymentMethod(m);
    setCheckoutError(null);
  }
  function handlePpnToggle(checked: boolean) {
    setPpnEnabled(checked);
  }
  function getStockForItem(item: MenuItem) {
    return getStockQuantity(item, branchInventory);
  }

  function handleCheckout() {
    if (cart.length === 0 || (!activeShift && !canBypassShift)) return;
    setCheckoutError(null);
    // Customer name is mandatory for Dine-in — block the checkout modal early.
    if (isDineIn && !customerName.trim()) {
      setCheckoutError("Nama pelanggan wajib diisi untuk pesanan Cash");
      return;
    }
    setConfirmPaymentModal(true);
  }

  async function handleConfirmPayment() {
    if (cart.length === 0 || (!activeShift && !canBypassShift)) return;
    if (isDineIn && !customerName.trim()) {
      setCheckoutError("Nama pelanggan wajib diisi untuk pesanan Cash");
      return;
    }
    if (createOrderMutation.isPending || duplicateCheckPending) return;

    setCheckoutError(null);

    // ADR 0032: look for an existing copy before writing anything. The
    // server runs the same rules again on submit, so a failed pre-check
    // (offline blip) does not turn into a lost sale.
    setDuplicateCheckPending(true);
    try {
      let duplicateCheck = await checkDuplicateOrders({
        data: {
          branchId: activeBranchId,
          channel,
          orderCode: channel !== "Dine-in" ? orderCode : undefined,
          customerName: channel === "Dine-in" ? customerName : undefined,
          totalAmount: finalTotal,
          items: buildOrderItems(),
        },
      });
      if (duplicateCheck.matches.length > 0) {
        setConfirmPaymentModal(false);
        setDuplicateWarning(duplicateCheck);
        return;
      }
    } catch (err) {
      console.error("Duplicate check failed:", err);
    } finally {
      setDuplicateCheckPending(false);
    }

    await submitOrder(false);
  }

  function buildOrderItems() {
    return cart.map(function (c) {
      return {
        recipeId: c.recipeId,
        brandId: c.brandId,
        quantity: c.quantity,
        price: c.price,
        selectedModifiers: c.modifiers.map(function (m) {
          return {
            groupId: m.groupId,
            modifierId: m.modifierId,
            price: m.price,
            isExclusion: m.isExclusion,
          };
        }),
        notes: c.notes,
      };
    });
  }

  async function submitOrder(confirmDuplicate: boolean) {
    if (cart.length === 0 || (!activeShift && !canBypassShift)) return;
    if (submitLock.current) return;
    submitLock.current = true;
    setConfirmPaymentModal(false);
    setDuplicateWarning(null);

    try {
      await createOrderMutation.mutateAsync({
        data: {
          branchId: activeBranchId,
          channel,
          customerName: channel === "Dine-in" ? customerName : undefined,
          orderCode: channel !== "Dine-in" ? orderCode : undefined,
          items: buildOrderItems(),
          voucherCode: appliedVoucher?.voucher.code,
          voucherDiscount: voucherDiscount > 0 ? voucherDiscount : undefined,
          taxAmount: taxAmount > 0 ? taxAmount : undefined,
          paymentMethod: paymentMethod,
          shiftId: activeShift?.id,
          notes: orderNotes || undefined,
          confirmDuplicate: confirmDuplicate || undefined,
        },
      });
    } catch (err) {
      console.error("Checkout error:", err);
      setCheckoutError(err instanceof Error ? err.message : "Transaksi gagal");
    } finally {
      submitLock.current = false;
    }
  }

  let consumePrintMutation = useMutation({
    mutationFn: consumePrintRequest,
    onMutate: async function (vars) {
      await queryClient.cancelQueries({ queryKey: ["active-requests"] });
      let prev = queryClient.getQueryData(["active-requests", orderIds]);
      // Remove the consumed print request from cache by requestId
      queryClient.setQueryData(["active-requests", orderIds], function (old: any) {
        if (!old) return old;
        return old.map(function (r: any) {
          if (r.print?.requestId === vars.data.requestId) {
            return { ...r, print: null };
          }
          return r;
        });
      });
      return { prev };
    },
    onError: function (_err, _vars, context) {
      if (context?.prev != null) {
        queryClient.setQueryData(["active-requests", orderIds], context.prev);
      }
    },
    onSettled: function () {
      void queryClient.invalidateQueries({ queryKey: ["active-requests"] });
    },
  });

  let requestReprintMutation = useMutation({
    mutationFn: requestReprint,
    onSuccess: function () {
      void queryClient.invalidateQueries({ queryKey: ["active-requests"] });
    },

    // Without this the failure is silent: call sites discard the rejected
    // promise with `void ...mutateAsync()`, so a refused action looked
    // exactly like an unresponsive control.
    onError: (error: Error) => {
      toast.error("Gagal meminta reprint", { description: error.message });
    },
  });

  function handleReprint(orderId: string) {
    void requestReprintMutation.mutateAsync({
      data: { orderId: orderId, requestType: "reprint" },
    });
  }

  function handleVoid() {
    if (!voidModal) return;
    if (voidModal.mode === "request") {
      // Cashier requesting cancel approval
      // SAFETY: the reason select is required and only offers the three
      // literal options; the submit button is disabled until one is chosen.
      void cancelRequestMutation.mutateAsync({
        data: {
          orderId: voidModal.orderId,
          reason: voidModal.reason as "Stok Habis" | "Salah Input" | "Customer Cancel",
        },
      });
    } else {
      // Admin direct void (no approval needed)
      void voidOrderMutation.mutateAsync({
        data: { orderId: voidModal.orderId, reason: voidModal.reason },
      });
    }
  }

  function handleOpenShift() {
    if (!user || !cashFloat) return;
    void openShiftMutation.mutateAsync({
      data: { branchId: activeBranchId, userId: user.id, cashFloat: Number(cashFloat) },
    });
  }

  /**
   * Chrome only shows its Local Network Access prompt for a real request to a
   * live localhost server, started by a tap. This button is that tap: it
   * probes Cleanter, reports the result, and offers a tap-to-retry when the
   * prompt did not appear. Never retry from a timer.
   */
  async function handleActivatePrinter() {
    setPrinterAccessPending(true);
    try {
      const result = await requestLoopbackAccess();
      if (result.kind === "granted") {
        toast.success("Printer siap", {
          description: "Izin akses perangkat sudah diberikan.",
        });
        return;
      }
      if (result.kind === "denied") {
        toast.error("Izin akses printer diblokir", {
          description:
            'Di Chrome: ⋮ → Setelan situs → situs ini → "Aplikasi di perangkat" → Izinkan.',
        });
        return;
      }
      if (result.bridgeReachable) {
        toast.info("Chrome sudah ditanya", {
          description:
            "Kalau pertanyaan izin tidak muncul, cek bagian atas layar lalu tap Izinkan.",
        });
        return;
      }
      toast.warning("Cleanter belum terjangkau", {
        description: "Buka aplikasi Cleanter, lalu tap Aktifkan Printer lagi.",
        action: {
          label: "Coba Lagi",
          onClick: function () {
            void handleActivatePrinter();
          },
        },
      });
    } finally {
      setPrinterAccessPending(false);
    }
  }

  // Take over the currently active shift (shown to logged-in same-branch staff
  // when another staff member holds it).
  function handleTakeOverShift() {
    if (!user || !activeShift) return;
    void takeOverShiftMutation.mutateAsync({
      data: { branchId: activeBranchId, userId: user.id, shiftId: activeShift.id },
    });
  }

  function handleAdjustCashFloat() {
    if (!activeShift || !cashAdjustAmount) return;
    const amount = Number(cashAdjustAmount);
    if (!amount || amount <= 0) return;
    void adjustCashFloatMutation.mutateAsync({
      data: {
        shiftId: activeShift.id,
        amountDelta: cashAdjustMode === "add" ? amount : -amount,
        reason: cashAdjustReason || undefined,
      },
    });
  }

  function handleCloseShift() {
    if (!actualCash || !activeShift) return;
    void closeShiftMutation.mutateAsync({
      data: { shiftId: activeShift.id, actualCash: Number(actualCash) },
    });
  }

  let canVoid = user?.role === "super_admin" || user?.role === "admin_pusat";
  let canRequestCancel = user?.role === "branch_admin";
  let canDirectPrint = !canRequestCancel; // super_admin, admin_pusat skip approval

  return (
    <RoleGuard allowedRoles={["super_admin", "admin_pusat", "branch_admin", "area_manager"]}>
      <div className="flex flex-1 min-h-0 flex-col lg:flex-row lg:items-start gap-4 lg:gap-6 -m-4 md:-m-6 overflow-hidden lg:overflow-visible">
        {/* Main Content */}
        <div className="flex-1 flex flex-col min-w-0 p-4 md:p-6 min-h-0 overflow-hidden lg:overflow-visible gap-4 isolate">
          {/* ── Top Bar — fieldset legend (no absolute overlap) ── */}
          <fieldset className="shrink-0 rounded-xl border bg-card px-3 py-3 md:px-4 space-y-3 shadow-sm">
            <legend className="px-2 text-xs font-medium flex items-center gap-1.5 ml-1 bg-card">
              <Store className="h-3 w-3 text-muted-foreground" />
              {isAdmin || isAreaManager ? (
                visibleBranches.length > 0 ? (
                  <select
                    value={activeBranchId}
                    onChange={function (e) {
                      setActiveBranchId(e.target.value);
                      setSelectedBrandId("");
                      setSelectedCategory("");
                      setSearchQuery("");
                      setCart([]);
                      setCheckoutError(null);
                      setHistoryPage(0);
                    }}
                    className="h-5 bg-transparent border-0 p-0 pr-4 text-xs font-medium focus:ring-0 focus:outline-none truncate max-w-[160px] sm:max-w-[200px]"
                  >
                    {visibleBranches.map(function (b) {
                      return (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      );
                    })}
                  </select>
                ) : (
                  <span className="truncate max-w-[160px] sm:max-w-[200px]">—</span>
                )
              ) : (
                <span className="truncate max-w-[160px] sm:max-w-[200px]">
                  {userBranch?.name ?? "Unknown"}
                </span>
              )}
            </legend>
            <div className="flex flex-wrap items-center gap-3">
              <select
                value={channel}
                onChange={function (e) {
                  // SAFETY: select only renders ORDER_CHANNEL_VALUES options
                  setChannel(e.target.value as (typeof ORDER_CHANNEL_VALUES)[number]);
                  setCheckoutError(null);
                }}
                className="h-8 flex-1 min-w-[140px] sm:flex-none sm:min-w-[160px] rounded-full border border-input bg-background px-3 text-sm font-medium"
              >
                {ORDER_CHANNEL_OPTIONS.map(function (c) {
                  return (
                    <option key={c.key} value={c.key}>
                      {c.label}
                    </option>
                  );
                })}
              </select>
              {/* Shift — same row as channel */}
              {activeShift ? (
                <span className="ml-auto inline-flex items-center gap-1 rounded-full border bg-emerald-500/10 border-emerald-500/20 p-1 pl-2.5">
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                    Aktif
                    {activeShift.holderName ? (
                      <span className="hidden md:inline">— {activeShift.holderName}</span>
                    ) : null}
                  </span>
                  {activeShift.holderUserId && activeShift.holderUserId !== user?.id ? (
                    <button
                      onClick={function () {
                        setShiftModal("takeover");
                      }}
                      className="h-7 shrink-0 whitespace-nowrap rounded-full bg-card border px-3 text-xs font-medium hover:bg-muted"
                    >
                      Take Over
                    </button>
                  ) : (
                    <button
                      onClick={function () {
                        setShiftModal("close");
                      }}
                      className="h-7 shrink-0 whitespace-nowrap rounded-full bg-card border px-3 text-xs font-medium hover:bg-muted"
                    >
                      Tutup
                    </button>
                  )}
                </span>
              ) : (
                <button
                  onClick={function () {
                    setShiftModal("open");
                  }}
                  className="ml-auto inline-flex items-center gap-1.5 h-8 shrink-0 whitespace-nowrap rounded-full bg-primary text-primary-foreground px-3.5 text-xs font-medium shadow-sm"
                >
                  <Clock3 className="h-3 w-3" />
                  Buka Shift
                </button>
              )}
              <button
                type="button"
                onClick={function () {
                  void handleActivatePrinter();
                }}
                disabled={printerAccessPending}
                aria-label="Aktifkan printer"
                title="Aktifkan izin printer dan cek Cleanter"
                className="inline-flex items-center gap-1.5 h-8 shrink-0 whitespace-nowrap rounded-full border bg-card px-3 text-xs font-medium hover:bg-muted disabled:opacity-50"
              >
                <Printer className="h-3 w-3" />
                <span className="hidden sm:inline">
                  {printerAccessPending ? "Memeriksa..." : "Printer"}
                </span>
              </button>
            </div>
            <div className="flex flex-col gap-2 md:flex-row md:items-center">
              <div className="relative flex-1 md:max-w-[360px]">
                {channel === "Dine-in" ? (
                  <input
                    required
                    placeholder="Nama Pelanggan (wajib)"
                    aria-label="Nama Pelanggan"
                    value={customerName}
                    onChange={function (e) {
                      setCustomerName(e.target.value);
                      if (checkoutError) setCheckoutError(null);
                    }}
                    className="h-9 w-full rounded-full border border-input bg-background px-3.5 text-sm"
                  />
                ) : (
                  <input
                    placeholder="Kode Order (Gofood / Grab / Shopee...)"
                    value={orderCode}
                    onChange={function (e) {
                      setOrderCode(e.target.value);
                    }}
                    className="h-9 w-full rounded-full border border-input bg-background px-3.5 text-sm"
                  />
                )}
              </div>
            </div>
          </fieldset>

          {/* ── Desktop MenuGrid ── */}
          <div className="hidden lg:block relative z-0 mt-2">
            <MenuGrid
              menuItems={menuItems}
              onAddToCart={handleAddToCart}
              getStockQuantity={getStockForItem}
              cart={cart}
              selectedBrandId={selectedBrandId}
              selectedCategory={selectedCategory}
              searchQuery={searchQuery}
              onSearchChange={handleSearchChange}
              onCategoryChange={handleCategoryChange}
              onBrandChange={handleBrandChange}
              categories={categories}
              brands={brands}
              cartTotal={cartTotal}
              voucherDiscount={voucherDiscount}
              taxAmount={taxAmount}
              finalTotal={finalTotal}
              ppnEnabled={ppnEnabled}
              pb1Rate={pb1Rate}
              channel={channel}
              isDineIn={isDineIn}
            />
          </div>
          {/* ── Mobile Tab Contents ── */}
          <div className="flex lg:hidden flex-1 flex-col min-h-0 overflow-hidden">
            {mobileTab === "menu" && (
              <div className={"flex-1 overflow-y-auto " + (cartCount > 0 ? "pb-32" : "pb-20")}>
                <MenuGrid
                  menuItems={menuItems}
                  onAddToCart={handleAddToCart}
                  getStockQuantity={getStockForItem}
                  cart={cart}
                  selectedBrandId={selectedBrandId}
                  selectedCategory={selectedCategory}
                  searchQuery={searchQuery}
                  onSearchChange={handleSearchChange}
                  onCategoryChange={handleCategoryChange}
                  onBrandChange={handleBrandChange}
                  categories={categories}
                  brands={brands}
                  cartTotal={cartTotal}
                  voucherDiscount={voucherDiscount}
                  taxAmount={taxAmount}
                  finalTotal={finalTotal}
                  ppnEnabled={ppnEnabled}
                  pb1Rate={pb1Rate}
                  channel={channel}
                  isDineIn={isDineIn}
                />
              </div>
            )}
            {mobileTab === "cart" && (
              <div className="flex-1 overflow-y-auto space-y-3 p-1 pb-20">
                {cart.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-16 text-center">
                    <div className="h-16 w-16 rounded-2xl bg-muted flex items-center justify-center mb-3">
                      <ShoppingCart className="h-7 w-7 text-muted-foreground/60" />
                    </div>
                    <p className="text-sm font-medium">Keranjang kosong</p>
                    <p className="text-xs text-muted-foreground mt-1">
                      Pilih menu untuk memulai pesanan
                    </p>
                    <button
                      onClick={function () {
                        setMobileTab("menu");
                      }}
                      className="mt-4 h-9 px-4 rounded-full bg-primary text-primary-foreground text-sm font-medium"
                    >
                      Lihat Menu
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="space-y-2">
                      {cart.map(function (item, idx) {
                        return (
                          <div key={idx} className="rounded-xl border bg-card p-3 flex gap-3">
                            <div className="flex-1 min-w-0">
                              <p className="text-sm font-medium leading-tight">{item.name}</p>
                              {item.modifiers.length > 0 && (
                                <div className="flex flex-wrap gap-1 mt-1">
                                  {item.modifiers.map(function (m, mi) {
                                    return (
                                      <span
                                        key={mi}
                                        className={
                                          "text-[10px] px-1.5 py-0.5 rounded-full border " +
                                          (m.isExclusion
                                            ? "bg-destructive/10 text-destructive border-destructive/20"
                                            : "bg-primary/10 text-primary border-primary/20")
                                        }
                                      >
                                        {m.isExclusion ? "Tanpa " : ""}
                                        {m.name}
                                      </span>
                                    );
                                  })}
                                </div>
                              )}
                              {item.notes && (
                                <p className="text-xs text-muted-foreground mt-1 italic line-clamp-2">
                                  \u201C{item.notes}\u201D
                                </p>
                              )}
                              <p className="text-sm font-semibold text-primary mt-1">
                                Rp {(item.price * item.quantity).toLocaleString("id-ID")}
                              </p>
                            </div>
                            <div className="flex flex-col items-end gap-2 shrink-0">
                              <button
                                onClick={function () {
                                  removeItem(idx);
                                }}
                                className="h-7 w-7 rounded-full border flex items-center justify-center text-muted-foreground hover:text-destructive"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                              <div className="flex items-center gap-1 rounded-full border bg-muted/30 p-1">
                                <button
                                  onClick={function () {
                                    updateQty(idx, -1);
                                  }}
                                  className="h-7 w-7 rounded-full bg-card border flex items-center justify-center shadow-sm"
                                >
                                  <Minus className="h-3 w-3" />
                                </button>
                                <span
                                  key={item.quantity}
                                  className="w-7 text-center text-sm font-semibold"
                                >
                                  {item.quantity}
                                </span>
                                <button
                                  onClick={function () {
                                    updateQty(idx, 1);
                                  }}
                                  className="h-7 w-7 rounded-full bg-card border flex items-center justify-center shadow-sm"
                                >
                                  <Plus className="h-3 w-3" />
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    <div className="rounded-xl border bg-card p-3 space-y-2">
                      <label className="text-xs font-medium text-muted-foreground">
                        Catatan Order
                      </label>
                      <textarea
                        value={orderNotes}
                        onChange={function (e) {
                          setOrderNotes(e.target.value);
                        }}
                        placeholder="Catatan untuk dapur / kasir..."
                        className="w-full rounded-xl border bg-background px-3 py-2 text-sm min-h-[60px] resize-none"
                      />
                    </div>
                    {allVouchers.length > 0 && (
                      <div className="rounded-xl border bg-card p-3 space-y-2">
                        <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                          <TicketPercent className="h-3.5 w-3.5" /> Voucher
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {allVouchers.map(function (v) {
                            let meetsMinOrder = cartTotal >= v.minOrder;
                            let isSelected = appliedVoucher?.voucher.id === v.id;
                            return (
                              <button
                                key={v.id}
                                onClick={function () {
                                  toggleVoucher(v);
                                }}
                                disabled={!meetsMinOrder}
                                className={
                                  "inline-flex items-center gap-1 rounded-full border px-2.5 py-1.5 text-xs " +
                                  (isSelected
                                    ? "border-primary bg-primary text-primary-foreground font-semibold"
                                    : meetsMinOrder
                                      ? "bg-card hover:border-primary/50"
                                      : "opacity-40 cursor-not-allowed")
                                }
                              >
                                <Percent className="h-3 w-3" />
                                {v.code}
                                <span
                                  className={
                                    isSelected
                                      ? "text-primary-foreground/80"
                                      : "text-muted-foreground"
                                  }
                                >
                                  {v.discountType === "percentage"
                                    ? "-" + v.discountValue + "%"
                                    : "-Rp" + v.discountValue.toLocaleString("id-ID")}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                    <div className="rounded-xl border bg-card p-3 space-y-2">
                      <div className="flex justify-between text-sm">
                        <span className="text-muted-foreground">Subtotal</span>
                        <span className="font-medium">Rp {cartTotal.toLocaleString("id-ID")}</span>
                      </div>
                      {voucherDiscount > 0 && (
                        <div className="flex justify-between text-sm">
                          <span className="text-muted-foreground">Diskon</span>
                          <span className="font-medium text-primary">
                            -Rp {voucherDiscount.toLocaleString("id-ID")}
                          </span>
                        </div>
                      )}
                      {isDineIn && pb1Rate > 0 && (
                        <label className="flex items-center justify-between py-1 cursor-pointer">
                          <span className="flex items-center gap-2 text-sm text-muted-foreground">
                            <input
                              type="checkbox"
                              checked={ppnEnabled}
                              onChange={function (e) {
                                handlePpnToggle(e.target.checked);
                              }}
                              className="h-4 w-4 rounded border-input"
                            />{" "}
                            PB1 {pb1Rate}%
                          </span>
                          {taxAmount > 0 && (
                            <span className="text-sm text-muted-foreground">
                              +Rp {taxAmount.toLocaleString("id-ID")}
                            </span>
                          )}
                        </label>
                      )}
                      <div className="flex justify-between text-base font-bold border-t pt-2">
                        <span>Total</span>
                        <span>Rp {finalTotal.toLocaleString("id-ID")}</span>
                      </div>
                      {isCashChannel ? (
                        <select
                          value={paymentMethod}
                          onChange={function (e) {
                            handlePaymentMethodChange(e.target.value);
                          }}
                          className="h-9 w-full rounded-full border bg-background px-3 text-sm"
                        >
                          <option value="Cash">Cash / Tunai</option>
                          <option value="QRIS">QRIS</option>
                          <option value="Transfer">Transfer</option>
                        </select>
                      ) : (
                        <div className="h-9 w-full rounded-full border bg-muted px-3 text-sm flex items-center text-muted-foreground">
                          Online Payment
                        </div>
                      )}
                      {cart.length > 0 && (
                        <div className="flex gap-2">
                          <button
                            onClick={function () {
                              void printBill({
                                cartItems: cart,
                                branchName: userBranch?.name ?? "Cabang",
                                branchAddress: userBranch?.location,
                                branchPhone: userBranch?.phone,
                                subtotal: cartTotal,
                                voucherDiscount: voucherDiscount,
                                taxAmount: taxAmount,
                                finalTotal: finalTotal,
                                customerName: customerName || undefined,
                                orderCode: orderCode || undefined,
                                channel: channel,
                              });
                            }}
                            className="flex-1 h-9 rounded-full border border-dashed text-sm font-medium text-muted-foreground hover:bg-muted flex items-center justify-center gap-1.5"
                          >
                            <Receipt className="h-3.5 w-3.5" /> Cetak Tagihan
                          </button>
                          <button
                            onClick={function () {
                              void printChecker({
                                cartItems: cart,
                                branchName: userBranch?.name ?? "Cabang",
                                branchAddress: userBranch?.location,
                                branchPhone: userBranch?.phone,
                                customerName: customerName || undefined,
                                orderCode: orderCode || undefined,
                                channel: channel,
                              });
                            }}
                            className="flex-1 h-9 rounded-full border border-dashed text-sm font-medium text-muted-foreground hover:bg-muted flex items-center justify-center gap-1.5"
                          >
                            <Receipt className="h-3.5 w-3.5" /> Cetak Checker
                          </button>
                        </div>
                      )}
                      <button
                        onClick={handleCheckout}
                        disabled={
                          cart.length === 0 ||
                          (!activeShift && !canBypassShift) ||
                          createOrderMutation.isPending
                        }
                        className="w-full h-11 rounded-full bg-primary text-primary-foreground text-sm font-semibold shadow-sm disabled:opacity-50"
                      >
                        {createOrderMutation.isPending
                          ? "Memproses..."
                          : isCashChannel
                            ? "Bayar Rp " + finalTotal.toLocaleString("id-ID")
                            : "Konfirmasi Pesanan"}
                      </button>
                      {!activeShift && !canBypassShift && (
                        <p className="text-xs text-center text-destructive">
                          Buka shift terlebih dahulu
                        </p>
                      )}
                      {checkoutError && (
                        <div className="rounded-xl bg-destructive/10 p-3 text-sm text-destructive flex items-start gap-2">
                          <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                          <div className="flex-1">
                            <p className="font-medium">Gagal</p>
                            {/* Multi-line: stock-block errors carry one reason per
                                insufficient ingredient (server joins with \n). */}
                            {checkoutError.split("\n").map(function (line, i) {
                              return (
                                <p key={i} className="text-xs opacity-80 whitespace-pre-line">
                                  {line}
                                </p>
                              );
                            })}
                          </div>
                          <button
                            onClick={function () {
                              setCheckoutError(null);
                            }}
                            className="shrink-0"
                          >
                            <X className="h-4 w-4" />
                          </button>
                        </div>
                      )}
                      {stockError && (
                        <div className="rounded-xl bg-amber-500/10 p-3 text-sm text-amber-700 flex items-center gap-2">
                          <AlertCircle className="h-4 w-4" />
                          <span className="flex-1">{stockError}</span>
                          <button
                            onClick={function () {
                              setStockError(null);
                            }}
                          >
                            <X className="h-4 w-4" />
                          </button>
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
            {mobileTab === "history" && (
              <div className="flex-1 overflow-y-auto pb-20">
                <div className="rounded-xl border bg-card overflow-hidden">
                  <div className="px-3 py-2 border-b bg-muted/20 flex items-center justify-between">
                    <h3 className="text-sm font-semibold flex items-center gap-1.5">
                      <History className="h-4 w-4" /> Riwayat Pesanan
                    </h3>
                    <span className="text-xs text-muted-foreground">
                      {totalHistoryPages !== null
                        ? "Hal " + (historyPage + 1) + " dari " + totalHistoryPages
                        : hasMoreOrders || historyPage > 0
                          ? "Hal " + (historyPage + 1)
                          : recentOrders.length + " pesanan"}
                    </span>
                  </div>
                  <div className="px-3 py-2 border-b bg-muted/20">
                    <HistoryDateFilter
                      dateFrom={orderDateFrom}
                      dateTo={orderDateTo}
                      onChange={function (from, to) {
                        setOrderDateFrom(from);
                        setOrderDateTo(to);
                        setHistoryPage(0);
                      }}
                    />
                    <div className="mt-1.5">
                      <select
                        value={orderChannelFilter}
                        onChange={function (e) {
                          // SAFETY: this select only renders
                          // ORDER_CHANNEL_OPTIONS keys plus the "" entry, so the
                          // value is always "" or a valid order_channel.
                          setOrderChannelFilter(
                            e.target.value as (typeof ORDER_CHANNEL_VALUES)[number] | "",
                          );
                          setHistoryPage(0);
                        }}
                        aria-label="Filter channel"
                        className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm font-medium text-foreground"
                      >
                        <option value="">Semua Channel</option>
                        {ORDER_CHANNEL_OPTIONS.map(function (c) {
                          return (
                            <option key={c.key} value={c.key}>
                              {c.label}
                            </option>
                          );
                        })}
                      </select>
                    </div>
                  </div>
                  <div className="divide-y max-h-[60vh] overflow-y-auto md:max-h-none">
                    {recentOrders.length === 0 ? (
                      <div className="py-12 text-center">
                        <History className="h-8 w-8 mx-auto text-muted-foreground/40 mb-2" />
                        <p className="text-sm text-muted-foreground">
                          {historyPage > 0
                            ? "Tidak ada pesanan lagi di halaman ini"
                            : hasHistoryDateFilter
                              ? "Belum ada pesanan pada rentang tanggal ini"
                              : "Belum ada pesanan"}
                        </p>
                      </div>
                    ) : (
                      recentOrders.map(function (o) {
                        const isVoid = o.status === "Void";
                        const req = activeRequestsMap[o.id];
                        const action = deriveOrderActionState({
                          status: o.status,
                          canDirectPrint,
                          printRequestStatus: req?.print?.status,
                          cancelRequestStatus: req?.cancel?.status,
                        });
                        const isExpanded = expandedOrderId === o.id;
                        return (
                          <div key={o.id}>
                            <div
                              className="flex items-center justify-between px-3 py-3 cursor-pointer select-none"
                              onClick={function () {
                                setExpandedOrderId(isExpanded ? null : o.id);
                              }}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                                  <span className="font-mono text-xs bg-muted px-1.5 py-0.5 rounded font-medium">
                                    #{shortOrderId(o.id || "")}
                                  </span>
                                  <span className="text-xs text-muted-foreground">
                                    {new Date(o.createdAt).toLocaleTimeString("id-ID", {
                                      timeZone: "Asia/Jakarta",
                                      hour: "2-digit",
                                      minute: "2-digit",
                                    })}
                                  </span>
                                  {isVoid && (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-destructive/10 text-destructive font-bold">
                                      VOID
                                    </span>
                                  )}
                                  {!isVoid && (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded-full border text-muted-foreground">
                                      {o.status}
                                    </span>
                                  )}
                                </div>
                                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 mt-1 min-w-0">
                                  <span
                                    title={channelLabel(o.channel)}
                                    className="shrink-0 inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full border border-primary/20 bg-primary/5 text-primary font-medium"
                                  >
                                    {channelLabel(o.channel)}
                                  </span>
                                  {historySpansMultipleBranches && o.branchName && (
                                    <span
                                      title={o.branchName}
                                      className="shrink-0 inline-flex items-center gap-1 max-w-[110px] min-[420px]:max-w-[150px] text-[10px] px-1.5 py-0.5 rounded-full border text-muted-foreground"
                                    >
                                      <Store className="h-2.5 w-2.5 shrink-0" />
                                      <span className="min-w-0 truncate">{o.branchName}</span>
                                    </span>
                                  )}
                                  <p className="flex-1 min-w-[96px] text-xs text-muted-foreground truncate">
                                    {o.orderCode || o.customerName || "-"}
                                  </p>
                                </div>
                              </div>
                              <div className="flex items-center gap-1 shrink-0 ml-2">
                                <span className="text-sm font-semibold">
                                  Rp {o.totalAmount.toLocaleString("id-ID")}
                                </span>
                                {action.print !== "hidden" && (
                                  <button
                                    onClick={function (e: React.MouseEvent) {
                                      e.stopPropagation();
                                      if (action.printIntent === "direct") {
                                        void printApprovedOrder(o.id);
                                        return;
                                      }
                                      if (action.printIntent === "consume-and-print") {
                                        if (req?.print?.requestId)
                                          void consumePrintMutation.mutateAsync({
                                            data: { requestId: req.print.requestId },
                                          });
                                        void printApprovedOrder(o.id);
                                      } else if (action.printIntent === "request") {
                                        handleReprint(o.id);
                                      }
                                    }}
                                    disabled={action.print === "pending"}
                                    className={
                                      "h-7 w-7 inline-flex items-center justify-center rounded-full border " +
                                      (action.print === "direct" || action.print === "active"
                                        ? "bg-primary text-primary-foreground border-primary"
                                        : action.print === "pending"
                                          ? "bg-amber-500/10 text-amber-700 border-amber-500/20"
                                          : "bg-card")
                                    }
                                  >
                                    <Receipt className="h-3.5 w-3.5" />
                                  </button>
                                )}
                                {!canVoid && canRequestCancel && action.cancel !== "hidden" && (
                                  <button
                                    onClick={function (e: React.MouseEvent) {
                                      e.stopPropagation();
                                      if (action.cancelIntent === "request")
                                        setVoidModal({
                                          orderId: o.id,
                                          reason: "",
                                          mode: "request",
                                        });
                                    }}
                                    disabled={action.cancel === "pending"}
                                    className={
                                      "h-7 px-1.5 inline-flex items-center justify-center rounded-full border text-[11px] font-medium " +
                                      (action.cancel === "pending"
                                        ? "bg-amber-500/10 text-amber-700 border-amber-500/20"
                                        : "border-destructive/30 text-destructive")
                                    }
                                  >
                                    {action.cancel === "pending" ? "..." : "Btl"}
                                  </button>
                                )}
                                {canVoid && !isVoid && (
                                  <button
                                    onClick={function (e: React.MouseEvent) {
                                      e.stopPropagation();
                                      setVoidModal({ orderId: o.id, reason: "" });
                                    }}
                                    className="h-7 w-7 inline-flex items-center justify-center rounded-full border text-destructive"
                                  >
                                    <X className="h-3.5 w-3.5" />
                                  </button>
                                )}
                                {/* ── Detail tray toggle ── */}
                                <button
                                  onClick={function (e: React.MouseEvent) {
                                    e.stopPropagation();
                                    setExpandedOrderId(isExpanded ? null : o.id);
                                  }}
                                  aria-expanded={isExpanded}
                                  aria-label={isExpanded ? "Tutup detail" : "Lihat detail"}
                                  className="h-7 w-7 inline-flex items-center justify-center rounded-full border bg-card text-muted-foreground"
                                >
                                  {isExpanded ? (
                                    <ChevronDown className="h-3.5 w-3.5" />
                                  ) : (
                                    <ChevronRight className="h-3.5 w-3.5" />
                                  )}
                                </button>
                              </div>
                            </div>
                            {/* ── Order detail tray (mimics /order-history expandable row) ── */}
                            {isExpanded && (
                              <div className="px-3 pb-3 animate-in fade-in-0 slide-in-from-top-1 duration-200">
                                <OrderItemsTray
                                  orderId={o.id}
                                  compact
                                  branchName={historySpansMultipleBranches ? o.branchName : null}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                  <HistoryPagination
                    page={historyPage}
                    hasNext={hasMoreOrders}
                    totalPages={totalHistoryPages}
                    onPageChange={setHistoryPage}
                  />
                </div>
              </div>
            )}
          </div>
          {/* Mobile Tabs — floating, follows sidebar */}
          <div className="fixed bottom-0 right-0 z-30 flex lg:hidden border-t bg-card/95 backdrop-blur supports-[backdrop-filter]:bg-card/80 p-2 pb-[max(8px,env(safe-area-inset-bottom))] left-0 md:left-[var(--sidebar-width)]">
            <div className="inline-flex w-full p-1 bg-muted rounded-full gap-1">
              <button
                onClick={function () {
                  setMobileTab("menu");
                }}
                aria-label="Menu"
                title="Menu"
                className={
                  "flex-1 inline-flex items-center justify-center gap-1.5 rounded-full px-2 min-h-[44px] text-sm font-medium transition-colors " +
                  (mobileTab === "menu"
                    ? "bg-card shadow-sm text-foreground"
                    : "text-muted-foreground")
                }
              >
                <UtensilsCrossed className="h-4 w-4" />
                <span className="sr-only">Menu</span>
              </button>
              <button
                onClick={function () {
                  setMobileTab("cart");
                }}
                aria-label={"Keranjang" + (cartCount > 0 ? " (" + cartCount + ")" : "")}
                title="Keranjang"
                className={
                  "flex-1 inline-flex items-center justify-center gap-1.5 rounded-full px-2 min-h-[44px] text-sm font-medium transition-colors relative " +
                  (mobileTab === "cart"
                    ? "bg-card shadow-sm text-foreground"
                    : "text-muted-foreground")
                }
              >
                <ShoppingCart className="h-4 w-4" />
                <span className="sr-only">Keranjang</span>
                {cartCount > 0 && (
                  <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary text-primary-foreground text-[11px] font-bold px-1">
                    {cartCount}
                  </span>
                )}
              </button>
              <button
                onClick={function () {
                  setMobileTab("history");
                }}
                aria-label={
                  "Riwayat" +
                  (ordersTotal !== null
                    ? " (" + ordersTotal + " pesanan)"
                    : recentOrders.length > 0
                      ? " (" + recentOrders.length + ")"
                      : "")
                }
                title="Riwayat"
                className={
                  "flex-1 inline-flex items-center justify-center gap-1.5 rounded-full px-2 min-h-[44px] text-sm font-medium transition-colors relative " +
                  (mobileTab === "history"
                    ? "bg-card shadow-sm text-foreground"
                    : "text-muted-foreground")
                }
              >
                <History className="h-4 w-4" />
                <span className="sr-only">Riwayat</span>
                {(ordersTotal ?? recentOrders.length) > 0 && (
                  <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted-foreground/10 text-muted-foreground text-[11px] font-bold px-1">
                    {historyBadgeCount}
                  </span>
                )}
              </button>
            </div>
          </div>
        </div>

        {/* Cart Sidebar — Desktop */}
        <CartSidebar
          cart={cart}
          cartCount={cartCount}
          cartTotal={cartTotal}
          voucherDiscount={voucherDiscount}
          taxAmount={taxAmount}
          finalTotal={finalTotal}
          ppnEnabled={ppnEnabled}
          pb1Rate={pb1Rate}
          channel={channel}
          isDineIn={isDineIn}
          paymentMethod={paymentMethod}
          selectedVoucher={appliedVoucher?.voucher ?? null}
          allVouchers={allVouchers}
          checkoutError={checkoutError}
          stockError={stockError}
          activeShift={activeShift}
          createOrderPending={createOrderMutation.isPending}
          canBypassShift={canBypassShift}
          onRemoveItem={removeItem}
          onUpdateQty={updateQty}
          onToggleVoucher={toggleVoucher}
          onPaymentMethodChange={handlePaymentMethodChange}
          onCheckout={handleCheckout}
          onPrintBill={function () {
            void printBill({
              cartItems: cart,
              branchName: userBranch?.name ?? "Cabang",
              branchAddress: userBranch?.location,
              branchPhone: userBranch?.phone,
              subtotal: cartTotal,
              voucherDiscount: voucherDiscount,
              taxAmount: taxAmount,
              finalTotal: finalTotal,
              customerName: customerName || undefined,
              orderCode: orderCode || undefined,
              channel: channel,
            });
          }}
          onPrintChecker={function () {
            void printChecker({
              cartItems: cart,
              branchName: userBranch?.name ?? "Cabang",
              branchAddress: userBranch?.location,
              branchPhone: userBranch?.phone,
              customerName: customerName || undefined,
              orderCode: orderCode || undefined,
              channel: channel,
            });
          }}
          onClearError={function () {
            setCheckoutError(null);
          }}
          onClearStockError={function () {
            setStockError(null);
          }}
          onPpnToggle={handlePpnToggle}
        >
          <OrderHistory
            recentOrders={recentOrders}
            canVoid={canVoid}
            canRequestCancel={canRequestCancel}
            canDirectPrint={canDirectPrint}
            activeRequests={activeRequestsMap}
            dateFrom={orderDateFrom}
            dateTo={orderDateTo}
            onDateChange={function (from: string, to: string) {
              setOrderDateFrom(from);
              setOrderDateTo(to);
              setHistoryPage(0);
            }}
            channelFilter={orderChannelFilter}
            onChannelFilterChange={function (channel) {
              setOrderChannelFilter(channel);
              setHistoryPage(0);
            }}
            page={historyPage}
            hasNextPage={hasMoreOrders}
            totalPages={totalHistoryPages}
            onPageChange={setHistoryPage}
            onPrintClick={function (orderId: string) {
              const req = activeRequestsMap[orderId];
              const action = deriveOrderActionState({
                canDirectPrint,
                printRequestStatus: req?.print?.status,
              });
              if (action.printIntent === "direct") {
                void printApprovedOrder(orderId);
                return;
              }
              if (action.printIntent === "consume-and-print") {
                if (req?.print?.requestId) {
                  void consumePrintMutation.mutateAsync({
                    data: { requestId: req.print.requestId },
                  });
                }
                void printApprovedOrder(orderId);
              } else if (action.printIntent === "request") {
                handleReprint(orderId);
              }
            }}
            onCancelClick={function (orderId: string) {
              const req = activeRequestsMap[orderId];
              const action = deriveOrderActionState({
                canDirectPrint,
                cancelRequestStatus: req?.cancel?.status,
              });
              if (action.cancelIntent === "request") {
                setVoidModal({ orderId: orderId, reason: "", mode: "request" });
              }
            }}
            onDirectVoid={function (orderId: string) {
              setVoidModal({ orderId: orderId, reason: "" });
            }}
          />
        </CartSidebar>
      </div>

      {/* Payment Confirmation Modal */}
      <Modal
        open={confirmPaymentModal}
        onClose={function () {
          setConfirmPaymentModal(false);
        }}
        title="Konfirmasi Pembayaran"
        size="md"
      >
        <div className="space-y-4">
          <div className="rounded-md bg-muted p-4 space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Channel</span>
              <span className="font-medium">{channel}</span>
            </div>
            {channel !== "Dine-in" && orderCode && (
              <div className="flex justify-between">
                <span className="text-muted-foreground">Kode Order</span>
                <span className="font-medium">{orderCode}</span>
              </div>
            )}
            {channel === "Dine-in" && customerName && (
              <div className="flex justify-between">
                <span className="text-muted-foreground">Pelanggan</span>
                <span className="font-medium">{customerName}</span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-muted-foreground">Jumlah Item</span>
              <span className="font-medium">{cart.length} item</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Metode Pembayaran</span>
              <span className="font-medium">{paymentMethod}</span>
            </div>
            <div className="flex justify-between border-t pt-2">
              <span className="font-semibold">Total</span>
              <span className="font-bold text-lg text-primary">
                Rp {finalTotal.toLocaleString("id-ID")}
              </span>
            </div>
          </div>

          {voucherDiscount > 0 && (
            <div className="rounded-md bg-primary/5 border border-primary/10 px-4 py-2 text-sm flex items-center gap-2">
              <TicketPercent className="h-4 w-4 text-primary" />
              <span>
                Diskon <strong>{selectedVoucher?.code}</strong>: - Rp{" "}
                {voucherDiscount.toLocaleString("id-ID")}
              </span>
            </div>
          )}

          <p className="text-xs text-muted-foreground">
            Pastikan pesanan sudah benar sebelum melanjutkan pembayaran.
          </p>

          <div className="flex justify-end gap-2">
            <button
              onClick={function () {
                setConfirmPaymentModal(false);
              }}
              className="h-10 px-6 rounded-md border text-sm font-medium"
            >
              Batal
            </button>
            <button
              onClick={handleConfirmPayment}
              disabled={createOrderMutation.isPending || duplicateCheckPending}
              className="h-10 px-6 rounded-md bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50"
            >
              {duplicateCheckPending
                ? "Memeriksa..."
                : createOrderMutation.isPending
                  ? "Memproses..."
                  : isCashChannel
                    ? "Bayar"
                    : "Konfirmasi"}
            </button>
          </div>
        </div>
      </Modal>

      {/* Duplicate Order Guard (ADR 0032) */}
      <DuplicateOrderModal
        open={duplicateWarning !== null}
        blocking={duplicateWarning?.blocking ?? false}
        matches={duplicateWarning?.matches ?? []}
        confirmPending={createOrderMutation.isPending}
        onClose={function () {
          setDuplicateWarning(null);
        }}
        onConfirm={function () {
          void submitOrder(true);
        }}
      />

      {/* Success Modal */}
      <SuccessModal
        order={successOrder}
        cartItems={cart}
        branch={
          userBranch
            ? { name: userBranch.name, location: userBranch.location, phone: userBranch.phone }
            : { name: "Cabang", location: "", phone: null }
        }
        onClose={function () {
          setSuccessOrder(null);
        }}
        onNewTransaction={function () {
          setSuccessOrder(null);
          resetForm();
        }}
        onPrintReceipt={function (order, cartItems, branch) {
          void printReceipt({
            order: order,
            cartItems: cartItems,
            branchName: branch.name,
            branchAddress: branch.location,
            branchPhone: branch.phone,
          });
        }}
      />

      {/* Void / Cancel Request Modal */}
      <Modal
        open={!!voidModal}
        onClose={function () {
          setVoidModal(null);
        }}
        title={voidModal?.mode === "request" ? "Minta Pembatalan" : "Batalkan Pesanan"}
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {voidModal?.mode === "request"
              ? "Ajukan permintaan pembatalan pesanan ini. Area Manager akan menyetujui atau menolak permintaan Anda."
              : "Apakah Anda yakin ingin membatalkan pesanan ini? Stok bahan baku akan dikembalikan."}
          </p>
          <div className="space-y-2">
            <label className="text-sm font-medium">Alasan Pembatalan</label>
            {voidModal?.mode === "request" ? (
              <select
                value={voidModal?.reason ?? ""}
                onChange={function (e) {
                  setVoidModal(function (prev) {
                    return prev ? { ...prev, reason: e.target.value } : null;
                  });
                }}
                required
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="" disabled>
                  Pilih alasan...
                </option>
                <option value="Stok Habis">Stok Habis</option>
                <option value="Salah Input">Salah Input</option>
                <option value="Customer Cancel">Customer Cancel</option>
              </select>
            ) : (
              <input
                type="text"
                value={voidModal?.reason ?? ""}
                onChange={function (e) {
                  setVoidModal(function (prev) {
                    return prev ? { ...prev, reason: e.target.value } : null;
                  });
                }}
                placeholder="Alasan pembatalan..."
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
              />
            )}
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={function () {
                setVoidModal(null);
              }}
              className="h-9 px-4 rounded-md border text-sm"
            >
              Batal
            </button>
            <button
              type="button"
              onClick={handleVoid}
              disabled={
                !voidModal?.reason || voidOrderMutation.isPending || cancelRequestMutation.isPending
              }
              className="h-9 px-4 rounded-md bg-destructive text-destructive-foreground text-sm disabled:opacity-50"
            >
              {voidOrderMutation.isPending || cancelRequestMutation.isPending
                ? "Memproses..."
                : voidModal?.mode === "request"
                  ? "Ajukan Permintaan"
                  : "Batalkan Pesanan"}
            </button>
          </div>
        </div>
      </Modal>

      {/* Modifier Modal */}
      {modifierModal && (
        <ModifierModalComp
          item={modifierModal.item}
          initial={modifierModal.selectedModifiers}
          initialNotes={modifierModal.itemNotes}
          onClose={function () {
            setModifierModal(null);
          }}
          onConfirm={function (modifiers, notes) {
            if (modifierModal) addItemToCart(modifierModal.item, modifiers, notes);
          }}
        />
      )}

      {/* Shift Modals */}
      <Modal
        open={shiftModal === "open"}
        onClose={function () {
          setShiftModal(null);
        }}
        title="Buka Shift"
      >
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Shift baru akan dibuka dan dicatat atas nama <strong>{user?.name ?? "kamu"}</strong>.
          </p>
          <div className="space-y-2">
            <label className="text-sm font-medium">Uang Kas / Modal Awal Laci (Rp)</label>
            <MoneyInput
              value={cashFloat ? Number(cashFloat) : null}
              onChange={(raw) => setCashFloat(raw === null ? "" : String(raw))}
              placeholder="0"
              autoFocus
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
            />
          </div>
          <button
            onClick={handleOpenShift}
            disabled={!cashFloat || openShiftMutation.isPending}
            className="w-full h-9 rounded-md bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50"
          >
            {openShiftMutation.isPending ? "Membuka..." : "Buka Shift"}
          </button>
          <button
            type="button"
            onClick={function () {
              void handleActivatePrinter();
            }}
            disabled={printerAccessPending}
            className="w-full h-9 rounded-md border text-sm font-medium inline-flex items-center justify-center gap-2 disabled:opacity-50"
          >
            <Printer className="h-4 w-4" />
            {printerAccessPending ? "Memeriksa..." : "Aktifkan Printer"}
          </button>
          <p className="text-xs text-muted-foreground">
            Chrome akan meminta izin "Aplikasi di perangkat" satu kali. Pilih Izinkan.
          </p>
        </div>
      </Modal>

      <Modal
        open={shiftModal === "takeover"}
        onClose={function () {
          setShiftModal(null);
        }}
        title="Take Over Shift"
      >
        <div className="space-y-4">
          {activeShift && (
            <div className="rounded-md bg-muted p-3 text-sm space-y-1">
              <p>
                Shift ini saat ini{" "}
                {activeShift.holderName ? `dipegang oleh ${activeShift.holderName}` : "aktif"}.{" "}
                Ambil alih untuk menjadi pemegang shift saat ini.
              </p>
              <p>
                Shift dimulai:{" "}
                {new Date(activeShift.startTime).toLocaleTimeString("id-ID", {
                  timeZone: "Asia/Jakarta",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </p>
            </div>
          )}
          <button
            onClick={handleTakeOverShift}
            disabled={takeOverShiftMutation.isPending}
            className="w-full h-9 rounded-md bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50"
          >
            {takeOverShiftMutation.isPending ? "Mengambil alih..." : "Ambil Alih"}
          </button>
        </div>
      </Modal>

      <Modal
        open={shiftModal === "close"}
        onClose={function () {
          setShiftModal(null);
        }}
        title="Tutup Shift"
      >
        <div className="space-y-4">
          {activeShift && (
            <div className="rounded-md bg-muted p-3 text-sm space-y-1">
              <p>
                Shift dimulai:{" "}
                {new Date(activeShift.startTime).toLocaleTimeString("id-ID", {
                  timeZone: "Asia/Jakarta",
                  hour: "2-digit",
                  minute: "2-digit",
                })}{" "}
                · dipegang oleh {activeShift.holderName ?? "-"}
              </p>
            </div>
          )}
          {activeShift && (
            <div className="rounded-md bg-muted p-3 text-sm space-y-1">
              <div className="flex justify-between">
                <span className="text-muted-foreground">Uang Kas (modal awal)</span>
                <span className="font-medium flex items-center gap-2">
                  Rp {(activeShift.cashFloat ?? 0).toLocaleString("id-ID")}
                  <button
                    onClick={function () {
                      setShiftModal("adjust-cash");
                    }}
                    className="h-6 rounded-full border bg-card px-2 text-xs font-medium hover:bg-muted"
                  >
                    Sesuaikan
                  </button>
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Penjualan tunai shift ini</span>
                <span className="font-medium">
                  Rp {(activeShift.cashSalesSoFar ?? 0).toLocaleString("id-ID")}
                </span>
              </div>
              <div className="flex justify-between border-t pt-1 font-semibold">
                <span>Perkiraan uang di laci</span>
                <span>Rp {(activeShift.expectedCash ?? 0).toLocaleString("id-ID")}</span>
              </div>
            </div>
          )}
          <div className="space-y-2">
            <label className="text-sm font-medium">Uang Fisik Aktual di Laci (Rp)</label>
            <MoneyInput
              value={actualCash ? Number(actualCash) : null}
              onChange={(raw) => setActualCash(raw === null ? "" : String(raw))}
              placeholder="0"
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
            />
            {activeShift && actualCash && (
              <p className="text-xs text-muted-foreground">
                Selisih vs perkiraan:{" "}
                <span
                  className={
                    Number(actualCash) - activeShift.expectedCash === 0
                      ? "text-success"
                      : "text-destructive font-medium"
                  }
                >
                  {Number(actualCash) - activeShift.expectedCash === 0
                    ? "cocok"
                    : `${Number(actualCash) - activeShift.expectedCash > 0 ? "+" : ""}${(
                        Number(actualCash) - activeShift.expectedCash
                      ).toLocaleString("id-ID")}`}
                </span>
              </p>
            )}
          </div>
          <button
            onClick={handleCloseShift}
            disabled={!actualCash || closeShiftMutation.isPending}
            className="w-full h-9 rounded-md bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50"
          >
            Tutup Shift
          </button>
        </div>
      </Modal>

      <Modal
        open={shiftModal === "adjust-cash"}
        onClose={function () {
          setShiftModal(null);
        }}
        title="Sesuaikan Uang Kas"
      >
        <div className="space-y-4">
          {activeShift && (
            <div className="rounded-md bg-muted p-3 text-sm flex justify-between">
              <span className="text-muted-foreground">Uang kas saat ini</span>
              <span className="font-medium">
                Rp {(activeShift.cashFloat ?? 0).toLocaleString("id-ID")}
              </span>
            </div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={function () {
                setCashAdjustMode("add");
              }}
              className={
                "h-9 rounded-md border text-sm font-medium " +
                (cashAdjustMode === "add"
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-background hover:bg-muted")
              }
            >
              Tambah Kas
            </button>
            <button
              onClick={function () {
                setCashAdjustMode("drop");
              }}
              className={
                "h-9 rounded-md border text-sm font-medium " +
                (cashAdjustMode === "drop"
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-background hover:bg-muted")
              }
            >
              Ambil dari Laci
            </button>
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">Nominal (Rp)</label>
            <MoneyInput
              value={cashAdjustAmount ? Number(cashAdjustAmount) : null}
              onChange={(raw) => setCashAdjustAmount(raw === null ? "" : String(raw))}
              placeholder="0"
              autoFocus
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">Alasan (opsional)</label>
            <input
              value={cashAdjustReason}
              onChange={(e) => setCashAdjustReason(e.target.value)}
              placeholder="Contoh: setoran sebagian ke safe / tambah uang kembalian"
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
            />
          </div>
          <button
            onClick={handleAdjustCashFloat}
            disabled={
              !cashAdjustAmount ||
              Number(cashAdjustAmount) <= 0 ||
              adjustCashFloatMutation.isPending
            }
            className="w-full h-9 rounded-md bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50"
          >
            {adjustCashFloatMutation.isPending ? "Menyimpan..." : "Simpan Penyesuaian"}
          </button>
        </div>
      </Modal>

      {/* Mobile sticky cart bar — thumb-reach when browsing menu */}
      {cartCount > 0 && mobileTab === "menu" && (
        <div className="fixed bottom-[calc(68px+env(safe-area-inset-bottom,0px))] left-3 right-3 md:left-[calc(var(--sidebar-width)+0.75rem)] z-30 flex items-center justify-between rounded-full bg-primary text-primary-foreground shadow-lg pl-3 pr-1.5 py-1.5 lg:hidden">
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-white/20">
              <ShoppingCart className="h-4 w-4" />
            </span>
            <div className="leading-tight">
              <p className="text-sm font-semibold leading-none">{cartCount} item</p>
              <p className="text-xs opacity-80 leading-none">
                Rp {finalTotal.toLocaleString("id-ID")}
              </p>
            </div>
          </div>
          <button
            onClick={function () {
              setMobileTab("cart");
            }}
            className="h-9 px-5 rounded-full bg-white text-primary text-sm font-semibold shadow-sm"
          >
            Lihat
          </button>
        </div>
      )}
    </RoleGuard>
  );
}
