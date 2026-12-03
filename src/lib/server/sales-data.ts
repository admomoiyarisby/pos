/**
 * Server functions for Data Penjualan (Sales Data) page.
 *
 * Provides CRUD for sales orders across all channels, with per-item entry.
 * External channel orders (Shopee, Grab, Gojek, TikTok) are fully editable.
 * POS orders (Dine-in) are read-only in the UI but stored in the same table.
 */
import { createServerFn } from "@tanstack/react-start";
import { db } from "#/lib/server/db";
import { z } from "zod";
import {
  orders,
  orderItems,
  orderItemModifiers,
  recipes,
  recipeModifierGroups,
  modifierGroups,
  modifiers,
  systemNotifications,
  users,
  areaManagerBranches,
  inventory,
  stockLedger,
  orderItemIngredients,
  ORDER_CHANNEL_VALUES,
} from "#/db/schema";
import { requireAuth, requireRole } from "#/lib/server/auth";
import { scopedBranchCondition, scopedBranchIds } from "./branch-scope";
import type { AppUser } from "./auth";
import { requireOpenPeriod } from "./period-lock";
import {
  resolveModifierCosts,
  resolveNewItemIngredients,
  resolvePersistedItemIngredients,
  type ResolvedItemIngredients,
} from "./ingredient-resolver";
import { modifierDisplayName } from "#/lib/pos-utils";
import { eq, ne, and, sql, desc, count, inArray, isNull } from "drizzle-orm";
import type { DbOrTx, DbTx } from "./ingredient-resolver";

// ─── Stock effects (Kartu Stok) ────────────────────────────────────────────
// Data Penjualan orders live in the same `orders` table as POS orders, so
// they must obey the same invariant: every inventory movement gets a
// stock_ledger row whose `balance` equals the post-write inventory quantity.
// These helpers apply a signed ingredient delta (BOM-resolved, modifiers and
// exclusions included) to a branch's inventory inside the caller's transaction.

type IngredientDelta = { ingredientId: string; quantity: number };

type SelectedModifier = {
  groupId: string;
  modifierId: string;
  isExclusion?: boolean;
  price?: number;
};

/**
 * Resolve the (branch, ingredient) inventory row, creating it at 0 when it has
 * never been seeded, and take the row lock.
 *
 * Every previous stock path silently skipped the movement — update *and*
 * ledger row — when `if (!inv) continue` found no inventory row for the
 * branch/ingredient pair. A sale, void, or restore would then appear to work
 * in the UI while nothing was recorded on Kartu Stok, which is how inventory
 * drifts with no audit trail at all. A missing row is a *setup gap*, not a
 * reason to drop a real movement: create the row, then apply and record.
 *
 * Same upsert-then-write pattern as `adjustBranchStockBatch`
 * (inventory.ts), which has always handled this correctly.
 */
export async function ensureInventoryRow(tx: DbOrTx, branchId: string, ingredientId: string) {
  await tx
    .insert(inventory)
    .values({ branchId, ingredientId, quantity: 0 })
    .onConflictDoNothing({ target: [inventory.branchId, inventory.ingredientId] });

  const [inv] = await tx
    .select()
    .from(inventory)
    .where(and(eq(inventory.branchId, branchId), eq(inventory.ingredientId, ingredientId)))
    .for("update")
    .limit(1);

  // Loud by construction: after the upsert the row must exist. If it somehow
  // does not (e.g. the ingredient row was deleted mid-transaction) the
  // movement is abandoned here rather than applied unrecorded.
  if (!inv) {
    throw new Error(
      `Inventory row tidak ditemukan dan gagal dibuat untuk ingredient ${ingredientId} di branch ${branchId}`,
    );
  }
  return inv;
}

/** Apply a signed ingredient delta to inventory, writing one ledger row per
 *  ingredient. Positive quantity = consumption (OUT); negative = restore (IN).
 *
 *  The ledger row is written unconditionally: the movement either happens and
 *  is recorded, or the transaction fails — never silently dropped. */
async function applyIngredientDelta(
  tx: DbTx,
  branchId: string,
  deltas: IngredientDelta[],
  reference: string,
  notes: string,
): Promise<void> {
  for (const delta of deltas) {
    if (delta.quantity === 0) continue;

    const inv = await ensureInventoryRow(tx, branchId, delta.ingredientId);

    const newQty = inv.quantity - delta.quantity;
    await tx
      .update(inventory)
      .set({ quantity: newQty, lastUpdated: new Date() })
      .where(eq(inventory.id, inv.id));

    await tx.insert(stockLedger).values({
      branchId,
      ingredientId: delta.ingredientId,
      type: delta.quantity > 0 ? "OUT" : "IN",
      quantity: Math.abs(delta.quantity),
      balance: newQty,
      reference,
      notes,
    });
  }
}

/**
 * Freeze an order item's resolved consumption into `order_item_ingredients`
 * (ADR 0020) so every later restore replays the transaction-time quantities
 * instead of re-resolving the (possibly edited) recipe BOM. ADR 0031 also
 * freezes each row's rupiah cost, so reports never re-price history.
 */
async function writeOrderItemIngredientSnapshot(
  tx: DbTx,
  orderItemId: string,
  ingredients: Array<{ ingredientId: string; quantity: number; cost?: number }>,
): Promise<void> {
  const rows = ingredients
    .filter((ing) => ing.quantity !== 0)
    .map((ing) => ({
      orderItemId,
      ingredientId: ing.ingredientId,
      quantity: ing.quantity,
      costAtTransaction: ing.cost ?? null,
    }));
  if (rows.length === 0) return;
  await tx
    .insert(orderItemIngredients)
    .values(rows)
    .onConflictDoUpdate({
      target: [orderItemIngredients.orderItemId, orderItemIngredients.ingredientId],
      set: {
        quantity: sql`excluded.quantity`,
        costAtTransaction: sql`excluded.cost_at_transaction`,
      },
    });
}

/** Freeze the selected modifier options for one order item. */
async function writeOrderItemModifiers(
  tx: DbTx,
  orderItemId: string,
  selectedModifiers: ReadonlyArray<SelectedModifier> | undefined,
  modifierCosts: ReadonlyMap<string, number>,
): Promise<void> {
  if (!selectedModifiers?.length) return;
  await tx.insert(orderItemModifiers).values(
    selectedModifiers.map((modifier) => ({
      orderItemId,
      modifierGroupId: modifier.groupId,
      modifierId: modifier.modifierId,
      cogsAtTransaction: modifierCosts.get(modifier.modifierId) ?? 0,
      priceAtTransaction: modifier.price ?? null,
    })),
  );
}

/** Net ingredient consumption across an item list (adds matching entries). */
function sumDeltas(...groups: IngredientDelta[][]): IngredientDelta[] {
  const map = new Map<string, number>();
  for (const group of groups) {
    for (const d of group) {
      map.set(d.ingredientId, (map.get(d.ingredientId) ?? 0) + d.quantity);
    }
  }
  return [...map].map(([ingredientId, quantity]) => ({ ingredientId, quantity }));
}

/** Resolve BOM consumption for the order's persisted items. */
async function resolveOrderDelta(orderId: string, tx?: DbTx): Promise<IngredientDelta[]> {
  const conn = tx ?? db;
  const items = await conn.select().from(orderItems).where(eq(orderItems.orderId, orderId));
  const groups = await Promise.all(
    items.map((oi) => resolvePersistedItemIngredients(oi.id, { tx })),
  );
  return sumDeltas(...groups.map((r) => r.ingredients));
}

/**
 * Get aggregated sales data for the sales data page.
 * Returns one row per order with item details.
 */
export const getSalesData = createServerFn({ method: "GET" })
  .validator(
    (data: {
      branchId?: string;
      channel?: string;
      verified?: string;
      dateFrom?: string;
      dateTo?: string;
      page?: number;
      limit?: number;
    }) => ({
      ...data,
      channel: z.enum(ORDER_CHANNEL_VALUES).optional().catch(undefined).parse(data.channel),
      // "verified" = sudah diperiksa, "unverified" = belum.
      verified: z.enum(["verified", "unverified"]).optional().catch(undefined).parse(data.verified),
    }),
  )
  .handler(async ({ data }) => {
    const user = await requireAuth();

    const page = data.page ?? 0;
    const limit = data.limit ?? 50;
    const offset = page * limit;

    // Build conditions
    const conditions = [];
    // The branch id comes from the URL, so it is narrowed to the caller's
    // assignment first: an auditor (or a branch admin) asking for another
    // branch gets their own scope, never the requested one.
    const branchCondition = await scopedBranchCondition(user, orders.branchId, data.branchId);
    if (branchCondition) {
      conditions.push(branchCondition);
    }
    if (data.channel) {
      conditions.push(eq(orders.channel, data.channel));
    }
    if (data.verified) {
      conditions.push(eq(orders.verified, data.verified === "verified"));
    }
    if (data.dateFrom) {
      // Jakarta local dates (matching finance.ts): the UI sends YYYY-MM-DD
      // strings and orders.createdAt is a NAIVE timestamp storing UTC
      // wall-clock time (see schema.ts), so convert UTC -> WIB before
      // comparing to the local date — JS Date boundaries align to UTC days
      // and shift the window by 7 hours.
      conditions.push(
        sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${data.dateFrom}`,
      );
    }
    if (data.dateTo) {
      conditions.push(
        sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${data.dateTo}`,
      );
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    // List intentionally includes Void orders so they stay visible in the
    // table (marked void in the UI). Aggregates exclude them — see
    // getSalesSummary. Pagination total below counts all rows shown.
    const result = await db
      .select({
        id: orders.id,
        branchId: orders.branchId,
        channel: orders.channel,
        orderCode: orders.orderCode,
        customerName: orders.customerName,
        subtotal: orders.subtotal,
        merchantDiscount: orders.merchantDiscount,
        platformDiscount: orders.platformDiscount,
        taxAmount: orders.taxAmount,
        totalAmount: orders.totalAmount,
        totalCogs: orders.totalCogs,
        mdrFee: orders.mdrFee,
        netSales: orders.netSales,
        status: orders.status,
        voidReason: orders.voidReason,
        notes: orders.notes,
        verified: orders.verified,
        createdAt: orders.createdAt,
        itemCount: count(orderItems.id),
      })
      .from(orders)
      .leftJoin(orderItems, eq(orders.id, orderItems.orderId))
      .where(where)
      .groupBy(orders.id)
      .orderBy(desc(orders.createdAt))
      .limit(limit)
      .offset(offset);

    // Get total count for pagination
    const [totalRow] = await db.select({ count: count() }).from(orders).where(where);

    return {
      orders: result,
      total: totalRow?.count ?? 0,
      page,
      limit,
    };
  });

/**
 * Get a single order with its items (for edit modal).
 */
export const getSalesOrderDetail = createServerFn({ method: "GET" })
  .validator((data: { id: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();

    const [order] = await db.select().from(orders).where(eq(orders.id, data.id)).limit(1);

    // The id is a client input: an order outside the caller's branch scope must
    // be indistinguishable from a missing one.
    if (!order) throw new Error("Order not found");
    const branchIds = await scopedBranchIds(user);
    if (branchIds && !branchIds.includes(order.branchId)) {
      throw new Error("Order not found");
    }

    const items = await db
      .select({
        id: orderItems.id,
        recipeId: orderItems.recipeId,
        quantity: orderItems.quantity,
        price: orderItems.price,
        cogsAtTransaction: orderItems.cogsAtTransaction,
        notes: orderItems.notes,
        recipeName: recipes.name,
      })
      .from(orderItems)
      .leftJoin(recipes, eq(orderItems.recipeId, recipes.id))
      .where(eq(orderItems.orderId, data.id));

    // Structured modifier rows (group + applied option), same shape as
    // getOrderWithItems so the detail views render "Group: options" per item.
    const itemIds = items.map((i) => i.id);
    let mods: {
      orderItemId: string;
      modifierGroupId: string;
      modifierGroupName: string | null;
      modifierId: string;
      modifierName: string | null;
      modifierAlias: string | null;
      price: number | null;
      isExclusion: boolean | null;
    }[] = [];
    if (itemIds.length > 0) {
      mods = await db
        .select({
          orderItemId: orderItemModifiers.orderItemId,
          modifierGroupId: orderItemModifiers.modifierGroupId,
          modifierGroupName: modifierGroups.name,
          modifierId: orderItemModifiers.modifierId,
          modifierName: modifiers.name,
          modifierAlias: modifiers.alias,
          price: modifiers.price,
          isExclusion: modifiers.isExclusion,
        })
        .from(orderItemModifiers)
        .leftJoin(modifiers, eq(orderItemModifiers.modifierId, modifiers.id))
        .leftJoin(modifierGroups, eq(orderItemModifiers.modifierGroupId, modifierGroups.id))
        .where(inArray(orderItemModifiers.orderItemId, itemIds));
    }

    return {
      ...order,
      items: items.map((i) => ({
        ...i,
        modifiers: mods
          .filter((m) => m.orderItemId === i.id)
          .map((m) => ({
            modifierGroupId: m.modifierGroupId,
            modifierGroupName: m.modifierGroupName,
            modifierId: m.modifierId,
            // `name` is the linked ingredient/menu for ingredient/recipe-kind
            // options; `alias` is the operator-facing label ("Normal Sugar"
            // over "Simple Syrup"). POS renders alias ?? name, so the admin
            // views must use the same fallback or they disagree with the till.
            modifierName: modifierDisplayName(m.modifierName, m.modifierAlias),
            price: m.price ?? 0,
            isExclusion: m.isExclusion ?? false,
          })),
      })),
    };
  });

/**
 * One selected modifier option on a sale line. `groupId` is the option's
 * modifier group; `modifierId` is the option itself. `isExclusion` mirrors the
 * POS contract and decides whether the resolver adds or removes ingredients.
 */
const selectedModifierInput = z.object({
  groupId: z.string().uuid(),
  modifierId: z.string().uuid(),
  isExclusion: z.boolean().optional(),
  price: z.number().int().min(0).optional(),
});

export interface SalesRecipeModifierGroup {
  modifierGroupId: string;
  groupName: string | null;
  minSelection: number;
  maxSelection: number;
  modifiers: {
    id: string;
    name: string;
    price: number;
    isExclusion: boolean;
  }[];
}

/**
 * Modifier groups/options offered by one recipe, for the Data Penjualan
 * create/edit form. Mirrors the POS modal's shape so the same picker can be
 * reused, but skips stock computation — the admin is recording a sale that
 * already happened, not checking a live cart.
 */
export const getSalesRecipeModifiers = createServerFn({ method: "GET" })
  .validator((data: { recipeId: string }) => data)
  .handler(async ({ data }): Promise<SalesRecipeModifierGroup[]> => {
    await requireAuth();

    const groups = await db
      .select({
        modifierGroupId: recipeModifierGroups.modifierGroupId,
        groupName: modifierGroups.name,
        minSelection: modifierGroups.minSelection,
        maxSelection: modifierGroups.maxSelection,
      })
      .from(recipeModifierGroups)
      .innerJoin(modifierGroups, eq(recipeModifierGroups.modifierGroupId, modifierGroups.id))
      .where(
        and(
          eq(recipeModifierGroups.recipeId, data.recipeId),
          // ADR-0009 mirror: tombstoned groups never appear in the picker.
          isNull(modifierGroups.deletedAt),
        ),
      )
      .orderBy(modifierGroups.sortOrder);

    if (groups.length === 0) return [];

    const groupIds = groups.map((g) => g.modifierGroupId);
    const options = await db
      .select({
        id: modifiers.id,
        modifierGroupId: modifiers.modifierGroupId,
        name: modifiers.name,
        alias: modifiers.alias,
        price: modifiers.price,
        isExclusion: modifiers.isExclusion,
      })
      .from(modifiers)
      .where(inArray(modifiers.modifierGroupId, groupIds))
      .orderBy(modifiers.sortOrder);

    return groups.map((group) => ({
      ...group,
      modifiers: options
        .filter((option) => option.modifierGroupId === group.modifierGroupId)
        .map((option) => ({
          id: option.id,
          // Same alias ?? name fallback as the POS menu.
          name: modifierDisplayName(option.name, option.alias) ?? "Modifier",
          price: option.price,
          isExclusion: option.isExclusion,
        })),
    }));
  });

/**
 * Create a new sales order with items.
 * Used by Admin Pusat to enter external channel orders.
 */
const createSalesOrderInput = z.object({
  branchId: z.string(),
  channel: z.enum(ORDER_CHANNEL_VALUES),
  orderCode: z.string().optional(),
  customerName: z.string().optional(),
  notes: z.string().optional(),
  date: z.string().optional(), // Override createdAt date (YYYY-MM-DD)
  items: z.array(
    z.object({
      recipeId: z.string(),
      quantity: z.number(),
      price: z.number(),
      notes: z.string().optional(),
      selectedModifiers: z.array(selectedModifierInput).optional(),
    }),
  ),
});

export const createSalesOrder = createServerFn({ method: "POST" })
  .validator((data: z.input<typeof createSalesOrderInput>) => createSalesOrderInput.parse(data))
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "admin_pusat");
    return createSalesOrderCore(user, data);
  });

/** The business logic behind `createSalesOrder`, parameterized by an explicit
 *  user so it can be driven directly (e.g. from integration tests). Mirrors the
 *  wrapper's `requireRole(...)` guard. */
export async function createSalesOrderCore(
  user: AppUser,
  data: z.output<typeof createSalesOrderInput>,
) {
  await requireOpenPeriod(user);

  // Calculate totals from the same composition the POS uses: base BOM, child
  // recipes, add-on modifiers and exclusions. Data Penjualan is not a special
  // COGS basis — one sale costs the same no matter which path recorded it.
  const resolvedPerItem = await Promise.all(
    data.items.map((item) =>
      resolveNewItemIngredients(item.recipeId, item.quantity, item.selectedModifiers, {
        includeCost: true,
      }),
    ),
  );
  const itemCogsList = resolvedPerItem.map((resolved) =>
    resolved.ingredients.reduce((sum, ingredient) => sum + (ingredient.cost ?? 0), 0),
  );
  const modifierCostsPerItem = await Promise.all(
    data.items.map((item) =>
      resolveModifierCosts(item.recipeId, item.quantity, item.selectedModifiers ?? [], {
        includeCost: true,
      }),
    ),
  );

  let subtotal = 0;
  for (let i = 0; i < data.items.length; i++) {
    subtotal += data.items[i].price * data.items[i].quantity;
  }
  const totalCogs = itemCogsList.reduce((sum, cost) => sum + cost, 0);
  const totalAmount = subtotal;
  const netSales = totalAmount;
  const delta = sumDeltas(...resolvedPerItem.map((r) => r.ingredients));

  // Create order in transaction
  const order = await db.transaction(async (tx) => {
    // Determine createdAt date
    let createdAt = new Date();
    if (data.date) {
      createdAt = new Date(data.date + "T12:00:00");
    }

    const [newOrder] = await tx
      .insert(orders)
      .values({
        branchId: data.branchId,
        channel: data.channel,
        orderCode: data.orderCode,
        customerName: data.customerName,
        subtotal,
        totalAmount,
        totalCogs,
        netSales,
        status: "Completed",
        notes: data.notes,
        createdAt,
        completedAt: createdAt,
      })
      .returning();

    // Insert items + modifiers + their frozen ingredient snapshot (ADR 0020).
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      const itemCogs = itemCogsList[i];
      const [orderItem] = await tx
        .insert(orderItems)
        .values({
          orderId: newOrder.id,
          recipeId: item.recipeId,
          quantity: item.quantity,
          price: item.price,
          cogsAtTransaction:
            item.quantity > 0 ? Math.max(0, Math.round(itemCogs / item.quantity)) : 0,
          notes: item.notes,
        })
        .returning();

      await writeOrderItemModifiers(
        tx,
        orderItem.id,
        item.selectedModifiers,
        modifierCostsPerItem[i],
      );
      await writeOrderItemIngredientSnapshot(tx, orderItem.id, resolvedPerItem[i].ingredients);
    }

    // Deduct inventory + write Kartu Stok rows (same as POS createOrder)
    await applyIngredientDelta(
      tx,
      data.branchId,
      delta,
      newOrder.id,
      `Data Penjualan ${newOrder.id.slice(0, 8)}`,
    );

    return newOrder;
  });

  // Create notification for affected branch
  await createSalesNotification({
    action: "create",
    orderId: order.id,
    branchId: data.branchId,
    channel: data.channel,
    orderCode: data.orderCode,
    userId: user.id,
    items: data.items,
  });

  return order;
}

const updateSalesOrderInput = z.object({
  id: z.string(),
  branchId: z.string(),
  channel: z.enum(ORDER_CHANNEL_VALUES),
  orderCode: z.string().optional(),
  customerName: z.string().optional(),
  notes: z.string().optional(),
  date: z.string().optional(),
  items: z.array(
    z.object({
      id: z.string().optional(), // Existing item ID (for updates)
      recipeId: z.string(),
      quantity: z.number(),
      price: z.number(),
      notes: z.string().optional(),
      // `undefined` = keep the item's existing modifiers; `[]` = remove them.
      selectedModifiers: z.array(selectedModifierInput).optional(),
    }),
  ),
});

/**
 * Update an existing sales order and its items.
 */
export const updateSalesOrder = createServerFn({ method: "POST" })
  .validator((data: z.input<typeof updateSalesOrderInput>) => updateSalesOrderInput.parse(data))
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "admin_pusat");
    return updateSalesOrderCore(user, data);
  });

/** The business logic behind `updateSalesOrder`, parameterized by an explicit
 *  user so it can be driven directly (e.g. from integration tests). Mirrors the
 *  wrapper's `requireRole(...)` guard. */
export async function updateSalesOrderCore(
  user: AppUser,
  data: z.output<typeof updateSalesOrderInput>,
) {
  await requireOpenPeriod(user);

  await db.transaction(async (tx) => {
    // Capture the order's pre-edit state for the stock reversal
    const [oldOrder] = await tx.select().from(orders).where(eq(orders.id, data.id)).limit(1);
    if (!oldOrder) throw new Error("Order not found");
    // A voided order's stock was already restored by the void. Editing it
    // would stack a second restore (plus a re-deduction) on top — the same
    // "the same thing recorded twice" family as ADR 0019. Corrections to a
    // voided order go through a new order, not an edit.
    if (oldOrder.status === "Void") {
      throw new Error("Order sudah di-void — buat order baru untuk mengoreksi input");
    }
    const oldDelta = await resolveOrderDelta(data.id, tx);

    // Load the existing items + modifiers before deleting anything. A caller
    // that omits `selectedModifiers` means "keep what is already attached";
    // only an explicit [] clears them. Without this, an edit silently stripped
    // modifier cost while keeping the modifier price baked into item.price.
    const existingItems = await tx.select().from(orderItems).where(eq(orderItems.orderId, data.id));
    const existingById = new Map(existingItems.map((item) => [item.id, item]));
    const existingModifierRows =
      existingItems.length > 0
        ? await tx
            .select({
              orderItemId: orderItemModifiers.orderItemId,
              modifierGroupId: orderItemModifiers.modifierGroupId,
              modifierId: orderItemModifiers.modifierId,
              isExclusion: modifiers.isExclusion,
              priceAtTransaction: orderItemModifiers.priceAtTransaction,
            })
            .from(orderItemModifiers)
            .innerJoin(modifiers, eq(orderItemModifiers.modifierId, modifiers.id))
            .where(
              inArray(
                orderItemModifiers.orderItemId,
                existingItems.map((item) => item.id),
              ),
            )
        : [];
    const modifiersByItem = new Map<string, SelectedModifier[]>();
    for (const row of existingModifierRows) {
      const list = modifiersByItem.get(row.orderItemId) ?? [];
      list.push({
        groupId: row.modifierGroupId,
        modifierId: row.modifierId,
        isExclusion: row.isExclusion,
        price: row.priceAtTransaction ?? undefined,
      });
      modifiersByItem.set(row.orderItemId, list);
    }

    // Keep the sale-time modifier price when the same option survives an edit.
    // Only a newly added option takes the price sent by the caller.
    const preserveModifierPrices = (
      item: (typeof data.items)[number],
      modifiers: SelectedModifier[],
    ): SelectedModifier[] => {
      if (!item.id) return modifiers;
      const existing = existingById.get(item.id);
      if (!existing || existing.recipeId !== item.recipeId) return modifiers;
      const existingByModifier = new Map(
        (modifiersByItem.get(existing.id) ?? []).map((modifier) => [modifier.modifierId, modifier]),
      );
      return modifiers.map((modifier) => {
        const previous = existingByModifier.get(modifier.modifierId);
        return previous ? { ...modifier, price: previous.price ?? modifier.price } : modifier;
      });
    };

    const effectiveModifiers = data.items.map((item) => {
      if (item.selectedModifiers !== undefined) {
        return preserveModifierPrices(item, item.selectedModifiers);
      }
      if (!item.id) return [];
      const existing = existingById.get(item.id);
      if (!existing) throw new Error("Item order tidak ditemukan di order ini");
      const existingModifiers = modifiersByItem.get(existing.id) ?? [];
      if (existing.recipeId !== item.recipeId && existingModifiers.length > 0) {
        throw new Error(
          "Modifier tidak bisa dipertahankan saat menu diganti. Kirim selectedModifiers eksplisit untuk item ini.",
        );
      }
      return existingModifiers;
    });

    // Resolve the new items' composition once; the snapshot, COGS and the
    // re-deduction must all agree (ADR 0020 / unified COGS basis). Sequential
    // on purpose: node-postgres queues parallel queries on one transaction
    // client but deprecates that pattern.
    const resolvedPerItem: ResolvedItemIngredients[] = [];
    const modifierCostsPerItem: Map<string, number>[] = [];
    for (let index = 0; index < data.items.length; index++) {
      const item = data.items[index];
      resolvedPerItem.push(
        await resolveNewItemIngredients(item.recipeId, item.quantity, effectiveModifiers[index], {
          includeCost: true,
          tx,
        }),
      );
      modifierCostsPerItem.push(
        await resolveModifierCosts(item.recipeId, item.quantity, effectiveModifiers[index], {
          includeCost: true,
          tx,
        }),
      );
    }
    const itemCogsList = resolvedPerItem.map((resolved) =>
      resolved.ingredients.reduce((sum, ingredient) => sum + (ingredient.cost ?? 0), 0),
    );

    let subtotal = 0;
    for (const item of data.items) subtotal += item.price * item.quantity;
    const totalCogs = itemCogsList.reduce((sum, cost) => sum + cost, 0);
    const totalAmount = subtotal;
    const netSales = totalAmount;
    const newDelta = sumDeltas(...resolvedPerItem.map((r) => r.ingredients));

    // Update order
    let createdAt: Date | undefined;
    if (data.date) {
      createdAt = new Date(data.date + "T12:00:00");
    }

    await tx
      .update(orders)
      .set({
        branchId: data.branchId,
        channel: data.channel,
        orderCode: data.orderCode,
        customerName: data.customerName,
        subtotal,
        totalAmount,
        totalCogs,
        netSales,
        notes: data.notes,
        createdAt,
        completedAt: createdAt,
      })
      .where(eq(orders.id, data.id));

    // Delete existing items and re-insert
    await tx.delete(orderItems).where(eq(orderItems.orderId, data.id));

    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      const itemCogs = itemCogsList[i];
      const [orderItem] = await tx
        .insert(orderItems)
        .values({
          orderId: data.id,
          recipeId: item.recipeId,
          quantity: item.quantity,
          price: item.price,
          cogsAtTransaction:
            item.quantity > 0 ? Math.max(0, Math.round(itemCogs / item.quantity)) : 0,
          notes: item.notes,
        })
        .returning();

      await writeOrderItemModifiers(
        tx,
        orderItem.id,
        effectiveModifiers[i],
        modifierCostsPerItem[i],
      );
      await writeOrderItemIngredientSnapshot(tx, orderItem.id, resolvedPerItem[i].ingredients);
    }

    // Reconcile stock: restore what the old items consumed (from the old
    // branch), deduct what the new items consume. Each side writes its own
    // Kartu Stok rows so the edit is fully traceable. The restore replays the
    // frozen per-item snapshot, so an edit of an order whose recipe has since
    // changed still puts back exactly what went out.
    await applyIngredientDelta(
      tx,
      oldOrder.branchId,
      oldDelta.map((d) => ({ ingredientId: d.ingredientId, quantity: -d.quantity })),
      data.id,
      `Edit Order (restore) ${data.id.slice(0, 8)}`,
    );
    await applyIngredientDelta(
      tx,
      data.branchId,
      newDelta,
      data.id,
      `Edit Order (deduct) ${data.id.slice(0, 8)}`,
    );
  });

  // Create notification
  await createSalesNotification({
    action: "update",
    orderId: data.id,
    branchId: data.branchId,
    channel: data.channel,
    orderCode: data.orderCode,
    userId: user.id,
    items: data.items,
  });

  return { success: true };
}

/**
 * Delete a sales order.
 */
export const deleteSalesOrder = createServerFn({ method: "POST" })
  .validator((data: { id: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "admin_pusat");
    return deleteSalesOrderCore(user, data);
  });

/** The business logic behind `deleteSalesOrder`, parameterized by an explicit
 *  user so it can be driven directly (e.g. from integration tests). Mirrors the
 *  wrapper's `requireRole(...)` guard. */
export async function deleteSalesOrderCore(user: AppUser, data: { id: string }) {
  await requireOpenPeriod(user);

  // Get order details before deletion (for notification)
  const [order] = await db.select().from(orders).where(eq(orders.id, data.id)).limit(1);

  if (!order) throw new Error("Order not found");

  // Get items for notification
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, data.id));

  // Restore the stock the order consumed + write Kartu Stok reversal rows,
  // before the cascade removes the order items the resolver reads.
  await db.transaction(async (tx) => {
    const oldDelta = await resolveOrderDelta(data.id, tx);
    await applyIngredientDelta(
      tx,
      order.branchId,
      oldDelta.map((d) => ({ ingredientId: d.ingredientId, quantity: -d.quantity })),
      data.id,
      `Delete Order (restore) ${data.id.slice(0, 8)}`,
    );
    await tx.delete(orders).where(eq(orders.id, data.id));
  });

  // Create notification
  await createSalesNotification({
    action: "delete",
    orderId: data.id,
    branchId: order.branchId,
    channel: order.channel,
    orderCode: order.orderCode,
    userId: user.id,
    items: items.map((i) => ({
      recipeId: i.recipeId,
      quantity: i.quantity,
      price: i.price,
    })),
  });

  return { success: true };
}

/**
 * Toggle the manual "sudah diperiksa" (verified) flag on a sales order.
 *
 * Purely informational — a reviewer marks the transaction as checked after
 * comparing it against the channel's report (marketplace payouts) or against
 * the cashier's shift/route sheet (Dine-in). No effect on aggregates, stock,
 * or exports. Audit context (who/when) is stamped on the row itself.
 */
export const toggleSalesOrderVerified = createServerFn({ method: "POST" })
  .validator((data: { id: string; verified: boolean }) => data)
  .handler(async ({ data }) => {
    const user = await requireRole("super_admin", "admin_pusat");
    return toggleSalesOrderVerifiedCore(user, data);
  });

/** The business logic behind `toggleSalesOrderVerified`, parameterized by an
 *  explicit user so it can be driven directly (e.g. from integration tests).
 *  Mirrors the wrapper's `requireRole(...)` guard. */
export async function toggleSalesOrderVerifiedCore(
  user: AppUser,
  data: { id: string; verified: boolean },
) {
  await requireOpenPeriod(user);

  const [order] = await db
    .select({ id: orders.id })
    .from(orders)
    .where(eq(orders.id, data.id))
    .limit(1);
  if (!order) throw new Error("Order not found");

  await db
    .update(orders)
    .set({
      verified: data.verified,
      verifiedAt: data.verified ? new Date() : null,
      verifiedById: data.verified ? user.id : null,
    })
    .where(eq(orders.id, data.id));

  return { success: true, verified: data.verified };
}

/**
 * Get sales summary (aggregated by channel for a date range).
 */
export const getSalesSummary = createServerFn({ method: "GET" })
  .validator((data: { branchId?: string; dateFrom?: string; dateTo?: string }) => data)
  .handler(async ({ data }) => {
    const user = await requireAuth();

    // Void orders stay visible in the list but never contribute to totals.
    const conditions = [ne(orders.status, "Void")];
    const branchCondition = await scopedBranchCondition(user, orders.branchId, data.branchId);
    if (branchCondition) {
      conditions.push(branchCondition);
    }
    if (data.dateFrom) {
      // Jakarta local dates (matching finance.ts) — see getSalesData above.
      conditions.push(
        sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') >= ${data.dateFrom}`,
      );
    }
    if (data.dateTo) {
      conditions.push(
        sql`DATE((${orders.createdAt} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta') <= ${data.dateTo}`,
      );
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    // Get summary by channel
    const byChannel = await db
      .select({
        channel: orders.channel,
        orderCount: count(),
        totalAmount: sql<number>`sum(${orders.totalAmount})`,
        totalCogs: sql<number>`sum(${orders.totalCogs})`,
      })
      .from(orders)
      .where(where)
      .groupBy(orders.channel);

    // Get overall totals
    const [totals] = await db
      .select({
        orderCount: count(),
        totalAmount: sql<number>`sum(${orders.totalAmount})`,
        totalCogs: sql<number>`sum(${orders.totalCogs})`,
      })
      .from(orders)
      .where(where);

    return {
      byChannel,
      totals: {
        orderCount: totals?.orderCount ?? 0,
        totalAmount: totals?.totalAmount ?? 0,
        totalCogs: totals?.totalCogs ?? 0,
      },
    };
  });

/**
 * Internal helper to create a notification when sales data changes.
 */
async function createSalesNotification(params: {
  action: "create" | "update" | "delete";
  orderId: string;
  branchId: string;
  channel: string;
  orderCode?: string | null;
  userId: string;
  items: { recipeId: string; quantity: number; price: number }[];
}) {
  try {
    // Get branch name
    const { branches } = await import("#/db/schema");
    const [branch] = await db
      .select({ name: branches.name })
      .from(branches)
      .where(eq(branches.id, params.branchId))
      .limit(1);

    // Get recipe names for items
    const recipeIds = params.items.map((i) => i.recipeId);
    const recipeNames =
      recipeIds.length > 0
        ? await db
            .select({ id: recipes.id, name: recipes.name })
            .from(recipes)
            .where(sql`${recipes.id} IN ${recipeIds}`)
        : [];

    const nameMap = new Map(recipeNames.map((r) => [r.id, r.name]));

    const itemList = params.items
      .map((i) => `${nameMap.get(i.recipeId) ?? "Unknown"} × ${i.quantity}`)
      .join(", ");

    const actionText =
      params.action === "create" ? "Dibuat" : params.action === "update" ? "Diubah" : "Dihapus";

    const title = `Pesanan ${actionText}`;
    const message = `Pesanan ${params.orderCode ?? "-"} (${params.channel}) ${actionText} oleh Admin Pusat. ${branch?.name ?? ""}. Item: ${itemList}`;

    // Find recipients: area managers assigned to this branch + branch admins for this branch
    const amRecipients = await db
      .select({ userId: areaManagerBranches.userId })
      .from(areaManagerBranches)
      .where(eq(areaManagerBranches.branchId, params.branchId));

    const baRecipients = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.branchId, params.branchId), eq(users.role, "branch_admin")));

    // Combine and deduplicate recipient IDs
    const recipientIds = [
      ...new Set([...amRecipients.map((r) => r.userId), ...baRecipients.map((r) => r.id)]),
    ];

    // Insert notification for each recipient
    for (const recipientId of recipientIds) {
      await db.insert(systemNotifications).values({
        userId: recipientId,
        title,
        message,
        type: params.action === "delete" ? "warning" : "info",
        priority: params.action === "delete" ? "urgent" : "normal",
      });
    }
  } catch (err) {
    console.error("Failed to create notification:", err);
  }
}
