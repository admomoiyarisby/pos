// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { toast } from "sonner";
import { z } from "zod";

import { checkBridgeHealth, requestLoopbackAccess } from "#/lib/print-bridge";
import { printBill, printChecker, printReceipt, printSCMInvoice } from "#/lib/pos-print";
import type { CartItem, OrderResult } from "#/lib/pos-types";

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

// The payload the bridge receives, read back through the same contract the
// layout code writes — so a malformed receipt is a test failure, not noise.
const blockSchema = z.union([
  z.object({
    type: z.literal("text"),
    text: z.string(),
    align: z.string().optional(),
    bold: z.boolean().optional(),
    underline: z.boolean().optional(),
    size: z.string().optional(),
  }),
  z.object({
    type: z.literal("row"),
    left: z.string(),
    right: z.string(),
    bold: z.boolean().optional(),
  }),
  z.object({ type: z.literal("divider"), char: z.string().optional() }),
  z.object({ type: z.literal("feed"), lines: z.number().optional() }),
]);

const printRequestSchema = z.object({
  content: z.array(blockSchema),
  paperWidth: z.number().optional(),
  cut: z.boolean().optional(),
  reference: z.string().optional(),
});

type PostedBlock = z.infer<typeof blockSchema>;

const cartItem: CartItem = {
  recipeId: "recipe-1",
  name: "Nasi Goreng",
  price: 15000,
  quantity: 2,
  modifiers: [
    { groupId: "g1", modifierId: "m1", name: "Extra Telur", price: 5000, isExclusion: false },
  ],
  notes: "",
};

const order: OrderResult = {
  id: "abcdef12-3456-7890-abcd-ef1234567890",
  branchId: "branch-1",
  channel: "Dine In",
  subtotal: 30990,
  taxAmount: 3099,
  totalAmount: 34089,
  totalCogs: 0,
  orderCode: "GF-123",
  customerName: "Budi",
  paymentMethod: "Cash",
  voucherCode: null,
  voucherDiscount: null,
  status: "Completed",
  voidReason: null,
  notes: null,
  shiftId: null,
  createdAt: new Date("2026-10-10T10:00:00.000Z"),
  completedAt: null,
};

const invoice = {
  code: "INV-SCM-001",
  dnCode: "DN-0001",
  totalAmount: 50000,
  status: "Unpaid",
  items: [{ ingredientName: "Ayam Fillet", quantity: 2, unitPrice: 25000, totalPrice: 50000 }],
  createdAt: new Date("2026-10-10T10:00:00.000Z"),
};

function bridgeResponse(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const printedBody = JSON.stringify({ status: "printed", jobId: "job-1" });

/**
 * jsdom has no Permissions API. Each test that cares about Chrome's Local
 * Network Access gate installs the state it wants and this restores whatever
 * jsdom had afterwards.
 */
let restorePermission: (() => void) | null = null;

function stubLoopbackPermission(state: () => PermissionState): void {
  const original = Object.getOwnPropertyDescriptor(navigator, "permissions");
  Object.defineProperty(navigator, "permissions", {
    configurable: true,
    value: { query: vi.fn().mockImplementation(async () => ({ state: state() })) },
  });
  restorePermission = function () {
    if (original) Object.defineProperty(navigator, "permissions", original);
    else Reflect.deleteProperty(navigator, "permissions");
    restorePermission = null;
  };
}

/** What Cleanter was handed, parsed. */
function postedRequest(): z.infer<typeof printRequestSchema> {
  const call = fetchMock.mock.calls[0];
  const body = z.string().parse(call[1]?.body);
  const parsed = printRequestSchema.safeParse(JSON.parse(body));
  if (!parsed.success) {
    throw new Error(`Cleanter received an unreadable print request: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** The blocks Cleanter received, in order. */
function postedBlocks(): PostedBlock[] {
  return postedRequest().content;
}

/**
 * Nothing may reach the print head wider than the roll: Cleanter clips an
 * overlong line with an ellipsis, and "Combo Hemat C (Crum..." tells the
 * kitchen nothing. So every block must already fit the paper, and must carry
 * no ellipsis of its own.
 */
function expectFitsPaper(blocks: PostedBlock[], width: number): void {
  let printed: string[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      printed.push(block.text);
      expect(block.text.length).toBeLessThanOrEqual(width);
    }
    if (block.type === "row") {
      printed.push(block.left, block.right);
      expect(block.left.length + block.right.length + 1).toBeLessThanOrEqual(width);
    }
  }
  expect(printed.join(" ")).not.toContain("...");
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(bridgeResponse(200, printedBody));
  // jsdom cannot open a print window; reaching the fallback is the assertion.
  vi.spyOn(window, "open").mockReturnValue(null);
});

afterEach(() => {
  restorePermission?.();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("thermal receipt printing", () => {
  it("posts the receipt to the local bridge on a 58mm roll", async () => {
    await printReceipt({
      order: order,
      cartItems: [cartItem],
      branchName: "Omoiyari Sudirman",
      branchAddress: "Jl. Sudirman 123",
      branchPhone: "08123456789",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:9100/print");
    const posted = postedRequest();
    expect(posted.paperWidth).toBe(58);
    expect(posted.cut).toBe(true);
    expect(posted.reference).toBe("GF-123");
    // Cleanter draws the columns; we only supply the content.
    const blocks = postedBlocks();
    expect(blocks[0]).toMatchObject({ type: "text", text: "Omoiyari" });
    expect(blocks).toContainEqual({
      type: "row",
      left: "2x Nasi Goreng",
      right: "30.000",
      bold: true,
    });
    // Full size, like the item — separated by the missing bold, not by a
    // smaller font.
    expect(blocks).toContainEqual({ type: "text", text: "   Extra Telur" });
    expect(blocks).toContainEqual({ type: "row", left: "TOTAL", right: "34.089", bold: true });
    expect(blocks[blocks.length - 1]).toEqual({ type: "feed", lines: 6 });
    // Bridged means never touching the browser print dialog.
    expect(window.open).not.toHaveBeenCalled();
  });

  it("ends every document with the agreed sign-off and a pull-off tail", async () => {
    for (const print of [
      () =>
        printReceipt({
          order: order,
          cartItems: [cartItem],
          branchName: "Omoiyari Sudirman",
        }),
      () =>
        printBill({
          cartItems: [cartItem],
          branchName: "Omoiyari Sudirman",
          subtotal: 30000,
          voucherDiscount: 0,
          taxAmount: 3000,
          finalTotal: 33000,
          orderCode: "B-1",
        }),
      () => printChecker({ cartItems: [cartItem], branchName: "Omoiyari Sudirman" }),
    ]) {
      fetchMock.mockClear();
      await print();
      const printed = postedBlocks()
        .map((block) => (block.type === "text" ? block.text : ""))
        .filter(Boolean);
      if (printed.includes("Terima kasih dan selamat menikmati.")) {
        expect(printed).toContain("INI BARU KARAAGE!");
      }
      // A cut flush against the last line has to be pulled off by hand, and a
      // short one tears inside the printer — so every document feeds a tail.
      expect(postedBlocks()[postedBlocks().length - 1]).toEqual({ type: "feed", lines: 6 });
    }
  });

  it("prints add-on wording the way the Web UI cart does", async () => {
    await printReceipt({
      order: order,
      cartItems: [
        {
          ...cartItem,
          modifiers: [
            {
              groupId: "g1",
              modifierId: "m1",
              name: "Extra Telur",
              price: 5000,
              isExclusion: false,
            },
            { groupId: "g2", modifierId: "m2", name: "Saus Sambal", price: 0, isExclusion: true },
          ],
        },
      ],
      branchName: "Omoiyari Sudirman",
    });

    const blocks = postedBlocks();
    expect(blocks).toContainEqual({ type: "text", text: "   Extra Telur" });
    expect(blocks).toContainEqual({ type: "text", text: "   Tanpa Saus Sambal" });
    // The "+"/"X" markers the receipt used to carry are not wording the Web
    // UI cart ever showed, and not wording a kitchen reads.
    expect(blocks.some((block) => block.type === "text" && block.text.includes("+ "))).toBe(false);
    expect(blocks.some((block) => block.type === "text" && block.text.includes("X "))).toBe(false);
  });

  it("wraps long lines instead of letting the printer clip them", async () => {
    await printReceipt({
      order: { ...order, customerName: "Dine in / Dapur Uyung Surabaya Barat" },
      cartItems: [
        {
          ...cartItem,
          name: "Combo Hemat C (Caramel + Free Pork + Extra Teh) Extra Beef 40gr Pork",
        },
      ],
      branchName: "Omoiyari Sudirman",
      branchAddress: "Jl. Batacenter kilometer 9 No. 12,(Block F) Surabaya Barat",
    });

    // Cleanter prints 32 characters across a 58mm roll.
    const blocks = postedBlocks();
    expectFitsPaper(blocks, 32);

    // The menu name survives whole, spread over lines, price on the last.
    const label = blocks
      .filter((block) => block.type === "text" || block.type === "row")
      .map((block) => (block.type === "row" ? block.left : block.text))
      .join(" ")
      .replace(/\s+/g, " ");
    expect(label).toContain(
      "2x Combo Hemat C (Caramel + Free Pork + Extra Teh) Extra Beef 40gr Pork",
    );

    const priceRow = blocks.find(
      (block) => block.type === "row" && block.right === "30.000" && block.bold === true,
    );
    expect(priceRow).toBeDefined();
  });

  it("keeps the invoice on 80mm without clipping a long ingredient name", async () => {
    await printSCMInvoice(
      {
        ...invoice,
        items: [
          {
            ingredientName: "Bahan Olahan Daging Ayam Fillet Beku Kemasan 1kg",
            quantity: 2,
            unitPrice: 25000,
            totalPrice: 50000,
          },
        ],
      },
      { showUnitPrice: true },
    );

    // Cleanter prints 48 characters across an 80mm roll.
    expectFitsPaper(postedBlocks(), 48);
  });

  it("keeps the bill's unpaid marking on the thermal print", async () => {
    await printBill({
      cartItems: [cartItem],
      branchName: "Omoiyari Sudirman",
      subtotal: 30000,
      voucherDiscount: 0,
      taxAmount: 3000,
      finalTotal: 33000,
      orderCode: "B-1",
    });

    const blocks = postedBlocks();
    expect(blocks[0]).toMatchObject({ type: "text", text: "BELUM DIBAYAR / UNPAID" });
    expect(blocks[blocks.length - 2]).toMatchObject({ type: "text", text: "BELUM DIBAYAR" });
  });
});

describe("thermal checker printing", () => {
  const checkerCart: CartItem = {
    ...cartItem,
    name: "Combo Hemat C (Caramel + Free Pork + Extra Teh)",
    modifiers: [
      { groupId: "g1", modifierId: "m1", name: "Saus Sambal", price: 3000, isExclusion: false },
      { groupId: "g2", modifierId: "m2", name: "Gula", price: 2000, isExclusion: true },
    ],
  };

  async function print() {
    await printChecker({
      cartItems: [checkerCart],
      branchName: "Omoiyari Sudirman",
      branchAddress: "Jl. Sudirman 123",
      branchPhone: "08123456789",
      customerName: "Dine in / Dapur Uyung",
      orderCode: "INV-02210",
      channel: "Dine-in",
    });
  }

  it("is titled CHECKER, not the bill's unpaid banner", async () => {
    await print();

    expect(postedRequest().paperWidth).toBe(58);
    expect(postedRequest().cut).toBe(true);
    expect(postedRequest().reference).toBe("INV-02210");
    const blocks = postedBlocks();
    expect(blocks[0]).toMatchObject({ type: "text", text: "CHECKER", size: "large" });
    expect(
      blocks.some((block) => block.type === "text" && block.text.includes("BELUM DIBAYAR")),
    ).toBe(false);
  });

  it("carries no price at all — not on the items, not in the totals", async () => {
    await print();

    const blocks = postedBlocks();
    const printed = blocks.map((block) =>
      block.type === "row" ? block.left + block.right : block.type === "text" ? block.text : "",
    );
    const paper = printed.join("\n");
    // No money anywhere: no totals block, no sign-off, no rupiah figure.
    expect(paper).not.toMatch(/Rp|\d{1,3}\.\d{3}|Subtotal|TOTAL|Diskon|PB1|KARAAGE|Terima kasih/);
    // The only two-column rows left are the ones identifying the order.
    const rows = blocks.filter((block) => block.type === "row");
    expect(rows.map((block) => (block.type === "row" ? block.left : ""))).toEqual([
      "Kode Order",
      "Pelanggan",
      "Channel",
    ]);
  });

  it("still lists the order in full, wrapped and add-ons included", async () => {
    await print();

    const blocks = postedBlocks();
    expectFitsPaper(blocks, 32);

    const label = blocks
      .filter((block) => block.type === "text")
      .map((block) => (block.type === "text" ? block.text : ""))
      .join(" ")
      .replace(/\s+/g, " ");
    expect(label).toContain("2x Combo Hemat C (Caramel + Free Pork + Extra Teh)");
    // Add-on wording still matches the Web UI cart.
    expect(label).toContain("Saus Sambal");
    expect(label).toContain("Tanpa Gula");

    // The bill's opening rows survive so the checker can tie the slip to an order.
    expect(blocks).toContainEqual({ type: "row", left: "Kode Order", right: "INV-02210" });
    expect(blocks).toContainEqual({
      type: "row",
      left: "Pelanggan",
      right: "Dine in / Dapur Uyung",
    });
    expect(blocks).toContainEqual({ type: "row", left: "Channel", right: "Cash" });
    expect(blocks[blocks.length - 1]).toEqual({ type: "feed", lines: 6 });
  });

  it("falls back to the browser dialog when no bridge answers", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    await printChecker({ cartItems: [cartItem], branchName: "Omoiyari Sudirman" });

    expect(window.open).toHaveBeenCalledWith("", "_blank");
  });
});

describe("thermal invoice printing", () => {
  it("uses an 80mm roll so item names and prices fit on one line each", async () => {
    await printSCMInvoice(invoice, { showUnitPrice: true });

    expect(postedRequest().paperWidth).toBe(80);
    const blocks = postedBlocks();
    expect(blocks).toContainEqual({ type: "row", left: "2 x Rp 25.000", right: "Rp 50.000" });
    expect(blocks).toContainEqual({
      type: "text",
      text: "Status: BELUM DIBAYAR",
      align: "center",
      size: "small",
    });
  });

  it("drops the HPP unit price when the caller hides it", async () => {
    await printSCMInvoice(invoice, { showUnitPrice: false });

    const blocks = postedBlocks();
    expect(blocks).toContainEqual({ type: "row", left: "Qty 2", right: "Rp 50.000" });
    expect(blocks.some((block) => block.type === "row" && block.left === "2 x Rp 25.000")).toBe(
      false,
    );
  });
});

describe("fallback behaviour", () => {
  it("uses the browser print dialog when no bridge answers", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    await printReceipt({ order: order, cartItems: [cartItem], branchName: "Omoiyari Sudirman" });

    expect(window.open).toHaveBeenCalledWith("", "_blank");
  });

  it("says on screen that it fell back, so a clipped receipt has a cause", async () => {
    let warning = vi.spyOn(toast, "warning");
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    await printReceipt({ order: order, cartItems: [cartItem], branchName: "Omoiyari Sudirman" });

    expect(warning).toHaveBeenCalledWith("Cleanter tidak terjangkau", expect.anything());
  });

  it("stays on the bridge when the printer itself failed, so nothing prints twice", async () => {
    fetchMock.mockResolvedValue(
      bridgeResponse(
        503,
        JSON.stringify({
          error: "printer_unreachable",
          detail: "The printer did not respond.",
          fix: "Check the printer is on, in range, and has paper.",
        }),
      ),
    );

    await printReceipt({ order: order, cartItems: [cartItem], branchName: "Omoiyari Sudirman" });

    expect(window.open).not.toHaveBeenCalled();
  });
});

describe("local network access permission", () => {
  it("asks Chrome to treat the bridge as a loopback target", async () => {
    await printReceipt({ order: order, cartItems: [cartItem], branchName: "Omoiyari Sudirman" });

    expect(fetchMock.mock.calls[0][1]).toMatchObject({ targetAddressSpace: "loopback" });
  });

  it("does not print or fall back when the permission is denied", async () => {
    stubLoopbackPermission(() => "denied");
    let error = vi.spyOn(toast, "error");

    await printReceipt({ order: order, cartItems: [cartItem], branchName: "Omoiyari Sudirman" });

    // No point reaching the bridge: Chrome refuses before the request leaves.
    expect(fetchMock).not.toHaveBeenCalled();
    // The browser dialog cannot reach a Bluetooth printer, so it must not open.
    expect(window.open).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith("Izin akses printer belum diberikan", expect.anything());
  });

  it("treats an unanswered prompt as a permission problem, not a missing bridge", async () => {
    stubLoopbackPermission(() => "prompt");
    fetchMock.mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    let error = vi.spyOn(toast, "error");

    await printReceipt({ order: order, cartItems: [cartItem], branchName: "Omoiyari Sudirman" });

    expect(window.open).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith("Izin akses printer belum diberikan", expect.anything());
  });

  it("still uses the browser on a desktop where the bridge is absent", async () => {
    stubLoopbackPermission(() => "granted");
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    await printReceipt({ order: order, cartItems: [cartItem], branchName: "Omoiyari Sudirman" });

    expect(window.open).toHaveBeenCalledWith("", "_blank");
  });
});

describe("bridge health", () => {
  it("reports a reachable bridge and its printer", async () => {
    stubLoopbackPermission(() => "granted");
    fetchMock.mockResolvedValue(
      bridgeResponse(200, JSON.stringify({ status: "ok", printer: { connected: true } })),
    );

    await expect(checkBridgeHealth()).resolves.toEqual({
      reachable: true,
      printerReady: true,
      permission: "granted",
    });
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:9100/health");
  });

  it("does not reach out when the permission is denied", async () => {
    stubLoopbackPermission(() => "denied");

    await expect(checkBridgeHealth()).resolves.toEqual({
      reachable: false,
      printerReady: false,
      permission: "denied",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("loopback access priming", () => {
  it("returns at once when the permission is already granted", async () => {
    stubLoopbackPermission(() => "granted");

    await expect(requestLoopbackAccess()).resolves.toEqual({ kind: "granted" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns denied without touching the bridge", async () => {
    stubLoopbackPermission(() => "denied");

    await expect(requestLoopbackAccess()).resolves.toEqual({ kind: "denied" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("turns a prompt into granted when the cashier allows the probe", async () => {
    let state: PermissionState = "prompt";
    stubLoopbackPermission(() => state);
    fetchMock.mockImplementation(async () => {
      state = "granted";
      return bridgeResponse(200, JSON.stringify({ status: "ok", printer: { connected: true } }));
    });

    await expect(requestLoopbackAccess()).resolves.toEqual({ kind: "granted" });
    // /health is the live request that makes Chrome show the prompt.
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:9100/health");
  });

  it("turns a prompt into denied when the cashier blocks the probe", async () => {
    let state: PermissionState = "prompt";
    stubLoopbackPermission(() => state);
    fetchMock.mockImplementation(async () => {
      state = "denied";
      throw new TypeError("Failed to fetch");
    });

    await expect(requestLoopbackAccess()).resolves.toEqual({ kind: "denied" });
  });

  it("says the prompt is still open when the bridge answered", async () => {
    stubLoopbackPermission(() => "prompt");
    fetchMock.mockResolvedValue(
      bridgeResponse(200, JSON.stringify({ status: "ok", printer: { connected: true } })),
    );

    await expect(requestLoopbackAccess()).resolves.toEqual({
      kind: "prompt",
      bridgeReachable: true,
    });
  });

  it("says the bridge is unreachable when nothing answered", async () => {
    stubLoopbackPermission(() => "prompt");
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    await expect(requestLoopbackAccess()).resolves.toEqual({
      kind: "prompt",
      bridgeReachable: false,
    });
  });
});

describe("browser fallback layout", () => {
  /** Capture what the fallback hands to the print dialog. */
  function capturePrintHtml() {
    let write = vi.spyOn(document, "write");
    // The fallback only writes into the window it opened, so an object that
    // inherits the real window (and with it the real document) is enough —
    // no Window stub has to be faked.
    vi.spyOn(window, "open").mockReturnValue(Object.create(window));
    return () => write.mock.calls.map((call) => call[0]).join("\n");
  }

  it("draws the page to the print head, not to the width of the roll", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    let html = capturePrintHtml();

    await printReceipt({ order: order, cartItems: [cartItem], branchName: "Omoiyari Rungkut" });

    // A 58mm roll is 48mm of head. Anything drawn past 48mm never reaches
    // paper, which is how a price column used to disappear and "Rp 35.000"
    // arrive as "Rp 3".
    expect(html()).toContain("size: 58mm auto");
    expect(html()).toContain("width: 48mm; box-sizing: border-box");
    expect(html()).not.toContain("width: 57mm");
    // The thermal head is the reference: a sans monospace tall enough for the
    // 12×24 dot cell, condensed by 0.1em so 32 characters still fit the 48mm
    // head, and the same `1x Name` item line with a 3-character add-on indent.
    expect(html()).toContain('font-family: "Roboto Mono"');
    expect(html()).toContain("font-size: 11px; line-height: 1.1; letter-spacing: -0.1em");
    expect(html()).toContain("2x Nasi Goreng");
    expect(html()).toContain(".addon { padding-left: 1.5em; }");
  });

  it("prints no logo image on any fallback document", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    let html = capturePrintHtml();

    await printReceipt({ order: order, cartItems: [cartItem], branchName: "Omoiyari Rungkut" });
    await printBill({
      cartItems: [cartItem],
      branchName: "Omoiyari Rungkut",
      subtotal: 30000,
      voucherDiscount: 0,
      taxAmount: 3000,
      finalTotal: 33000,
      orderCode: "B-1",
    });
    await printChecker({ cartItems: [cartItem], branchName: "Omoiyari Rungkut" });

    // The thermal path has no logo, and an image would delay window.print().
    expect(html()).not.toContain("<img");
  });

  it("keeps Jml and Nama Menu apart instead of printing JmlNama Menu", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    let html = capturePrintHtml();

    await printReceipt({ order: order, cartItems: [cartItem], branchName: "Omoiyari Rungkut" });

    expect(html()).toContain(".colhead { display: flex; justify-content: space-between");
    expect(html()).toContain("Jml&nbsp;&nbsp;Nama Menu");
    // The thermal row uses one label, not a separate quantity column.
    expect(html()).not.toContain('class="qty"');
  });

  it("gives the checker the same two-column-free header as the thermal slip", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    let html = capturePrintHtml();

    await printChecker({ cartItems: [cartItem], branchName: "Omoiyari Rungkut" });

    expect(html()).toContain('<div class="colhead">Jml&nbsp;&nbsp;Nama Menu</div>');
    expect(html()).not.toContain('class="qty"');
  });
});
