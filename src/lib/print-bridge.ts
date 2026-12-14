// ============================================================
// Cleanter print bridge — the transport between this web app and a
// Bluetooth Classic (ESC/POS) thermal printer on an Android tablet.
//
// Cleanter (https://cleanter.cleancode.id/docs) is a free Android app
// that runs a localhost-only HTTP server on the tablet. We POST a
// receipt as JSON; Cleanter converts it into ESC/POS bytes and sends
// them to a printer already paired in Android settings. No SDK, no
// driver, no cloud — and the page never touches Bluetooth itself,
// which browsers cannot do for Bluetooth Classic printers.
//
// The bridge and the web app must run on the same tablet, so a missing
// bridge is the normal case on desktop: callers keep the browser print
// dialog as the fallback.
// ============================================================

import { z } from "zod";

/** Cleanter listens on loopback only; the port is not configurable. */
const BRIDGE_URL = "http://localhost:9100";

/**
 * /print answers only once the printer has taken the job, so it can block
 * for a few seconds while a slow head works through a long receipt. A
 * refused connection (no bridge installed) fails immediately, so a long
 * timeout costs nothing on desktop and never turns one print into two
 * through the caller's fallback path.
 */
const BRIDGE_TIMEOUT_MS = 20_000;

/**
 * The first print on a tablet also waits for Chrome's Local Network Access
 * prompt. The cashier has to read it and tap Allow, so the print itself must
 * not time out while the bubble is open.
 */
export const BRIDGE_PERMISSION_TIMEOUT_MS = 60_000;

/** Cleanter's /health answers at once; only used for a status probe. */
const HEALTH_TIMEOUT_MS = 2_000;

/**
 * Chrome treats a call from a public https page to localhost as a Local
 * Network Access request. Declaring the address space up front keeps the
 * request out of mixed-content checks and lets Chrome ask for the permission
 * instead of refusing it silently.
 */
type LoopbackRequestInit = RequestInit & { targetAddressSpace: "loopback" };

/**
 * Chrome 145 split the permission in two; 142-144 only knew the combined
 * name. Try both so the answer is the same on either tablet.
 */
const LOOPBACK_PERMISSION_NAMES = ["loopback-network", "local-network-access"] as const;

export type LoopbackPermission = PermissionState | "unknown";

export type BridgeAlign = "left" | "center" | "right";
export type BridgeTextSize = "small" | "normal" | "large";
export type BridgeBarcodeFormat = "EAN13" | "CODE128" | "CODE39";

/**
 * One printable line, in the order submitted. Cleanter pads `row` out to
 * the paper width, so column alignment is its job; ours is the content.
 */
export type BridgeBlock =
  | {
      type: "text";
      text: string;
      align?: BridgeAlign;
      bold?: boolean;
      underline?: boolean;
      size?: BridgeTextSize;
    }
  | { type: "row"; left: string; right: string; bold?: boolean }
  | { type: "divider"; char?: string }
  | { type: "feed"; lines?: number }
  | { type: "qr"; data: string; size?: number; align?: BridgeAlign }
  | {
      type: "barcode";
      data: string;
      format: BridgeBarcodeFormat;
      align?: BridgeAlign;
      height?: number;
    }
  | { type: "image"; base64: string; align?: BridgeAlign; dither?: boolean };

export interface BridgePrintRequest {
  content: BridgeBlock[];
  /** 80 or 58 (mm) — sets Cleanter's line width to 48 or 32 characters. */
  paperWidth?: number;
  cut?: boolean;
  /**
   * Free label for Cleanter's own job list, so a failed receipt can be
   * identified and reprinted from the tablet. Never printed on paper.
   */
  reference?: string;
}

export type BridgePrintResult =
  | { kind: "printed" }
  /** Nothing answered on this device — caller falls back to the browser. */
  | { kind: "unavailable" }
  /**
   * Chrome's Local Network Access permission is denied or was never granted.
   * Retrying cannot fix it; the cashier has to allow "Apps on device".
   */
  | { kind: "permission" }
  /**
   * The bridge took the connection but never finished the job. The print may
   * still come out, so the caller must not fall back and print a second one.
   */
  | { kind: "timeout" }
  /**
   * The bridge answered but could not print. `message` is Cleanter's own
   * copy, written for the person standing at the counter.
   */
  | { kind: "failed"; message: string };

/** A 503 body names the failure and carries a counter-ready `fix` sentence. */
const bridgeErrorSchema = z.object({
  error: z.string().optional(),
  detail: z.string().optional(),
  fix: z.string().optional(),
});

const bridgeHealthSchema = z.object({
  status: z.string().optional(),
  version: z.string().optional(),
  printer: z.object({ connected: z.boolean().optional() }).optional(),
});

/**
 * What Chrome thinks of this origin's loopback access. `unknown` means the
 * browser has no Permissions API or does not know either permission name.
 */
export async function loopbackPermission(): Promise<LoopbackPermission> {
  const permissions = globalThis.navigator?.permissions;
  if (!permissions?.query) return "unknown";
  for (const name of LOOPBACK_PERMISSION_NAMES) {
    try {
      // SAFETY: Chrome accepts both permission names at runtime (145+ and
      // 142-144); the DOM lib only types the older ones. An unsupported name
      // rejects, and the catch moves on to the next alias.
      const status = await permissions.query({ name: name as PermissionName });
      return status.state;
    } catch {
      // Unsupported name on this Chrome; try the next alias.
    }
  }
  return "unknown";
}

export async function printViaBridge(
  request: BridgePrintRequest,
  options: { timeoutMs?: number } = {},
): Promise<BridgePrintResult> {
  let response: Response;
  try {
    const init: LoopbackRequestInit = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      // Chrome only asks for the loopback permission from a user gesture, and
      // the permit is sticky: once denied, every print is refused until the
      // cashier resets it in site settings.
      targetAddressSpace: "loopback",
      signal: AbortSignal.timeout(options.timeoutMs ?? BRIDGE_TIMEOUT_MS),
    };
    response = await fetch(`${BRIDGE_URL}/print`, init);
  } catch (error) {
    const permission = await loopbackPermission();
    if (permission === "denied") return { kind: "permission" };
    if (
      error instanceof DOMException &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      // An unanswered permission prompt looks exactly like a slow print. The
      // state tells the two apart; the caller must not open the browser
      // dialog for either, because the job may still be on the tablet.
      return { kind: permission === "prompt" ? "permission" : "timeout" };
    }
    return { kind: "unavailable" };
  }

  if (response.ok) return { kind: "printed" };

  const payload = await response.json().catch(() => null);
  const parsed = bridgeErrorSchema.safeParse(payload);
  return {
    kind: "failed",
    message: parsed.success
      ? (parsed.data.fix ?? parsed.data.detail ?? parsed.data.error ?? `HTTP ${response.status}`)
      : `HTTP ${response.status}`,
  };
}

export interface BridgeHealth {
  /** Cleanter answered on this device. */
  reachable: boolean;
  /** A paired printer is connected, when Cleanter reported its status. */
  printerReady: boolean;
  /** The loopback permission at the time of the probe. */
  permission: LoopbackPermission;
}

/**
 * Probe Cleanter before the cashier commits to a print. Call it from a tap,
 * never on page load: an https page's first localhost request is what shows
 * Chrome's permission prompt, and a page-load request is refused without one.
 */
export async function checkBridgeHealth(): Promise<BridgeHealth> {
  const permission = await loopbackPermission();
  const unreachable: BridgeHealth = { reachable: false, printerReady: false, permission };
  if (permission === "denied") return unreachable;

  try {
    const init: LoopbackRequestInit = {
      // A healthy bridge answers at once. While Chrome's prompt is open the
      // probe has to wait for the cashier, exactly like the print does.
      signal: AbortSignal.timeout(
        permission === "prompt" ? BRIDGE_PERMISSION_TIMEOUT_MS : HEALTH_TIMEOUT_MS,
      ),
      targetAddressSpace: "loopback",
    };
    const response = await fetch(`${BRIDGE_URL}/health`, init);
    if (!response.ok) return unreachable;
    const parsed = bridgeHealthSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) return { reachable: true, printerReady: false, permission };
    return {
      reachable: true,
      printerReady: parsed.data.printer?.connected === true,
      permission,
    };
  } catch {
    return unreachable;
  }
}

export type LoopbackAccess =
  | { kind: "granted" }
  | { kind: "denied" }
  | { kind: "prompt"; bridgeReachable: boolean };

/**
 * Try to make Chrome show its Local Network Access prompt.
 *
 * There is no `permissions.request()` for this permission. Chrome shows the
 * prompt only for a real request to a live localhost server, started by a user
 * gesture. Call this from a button tap, never from a timer or page load: an
 * automatic request is refused without a prompt and can make the refusal
 * stick.
 */
export async function requestLoopbackAccess(): Promise<LoopbackAccess> {
  const before = await loopbackPermission();
  if (before === "granted") return { kind: "granted" };
  if (before === "denied") return { kind: "denied" };

  // /health is enough to trigger the prompt and does not print paper.
  const health = await checkBridgeHealth();
  const after = await loopbackPermission();

  if (after === "granted") return { kind: "granted" };
  if (after === "denied") return { kind: "denied" };
  return { kind: "prompt", bridgeReachable: health.reachable };
}
