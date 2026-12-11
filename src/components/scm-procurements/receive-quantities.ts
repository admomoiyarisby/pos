import type { ScmItemRow } from "./ScmItemTable";

/**
 * The three quantities a receive row shows. Kept in one place so the
 * "Diterima" field, the read-only "Ditolak (auto)" cell, the reason guard,
 * and the finish-receive payload can never disagree.
 */
export interface ReceiveQuantities {
  /** Quantity the shipper picked; 0 when the line never shipped. */
  picked: number;
  /** Quantity displayed in the "Diterima" field. */
  received: number;
  /** Quantity displayed in "Ditolak (auto)" and submitted by finish-receive. */
  rejected: number;
}

/**
 * Derive the receive quantities for a row.
 *
 * Regression (client report, 2026-12-09): the "Selesai Review" button was
 * disabled while every row on screen showed "Ditolak (auto) 0". The cell was
 * computed as `picked - received`, but the reason guard read the persisted
 * `rejectedQuantity`; a stored rejection whose received quantity had been
 * defaulted back to the full picked quantity was invisible, so the user had
 * nothing to fix.
 */
export function receiveQuantitiesOf(
  item: Pick<ScmItemRow, "pickedQuantity" | "receivedQuantity">,
): ReceiveQuantities {
  const picked = item.pickedQuantity ?? 0;
  const received = item.receivedQuantity ?? picked;
  // Clamp: a received quantity above picked (old/corrupt rows) must not
  // produce a negative rejection that the server would refuse anyway.
  return { picked, received, rejected: Math.max(0, picked - received) };
}

/**
 * The received quantity to put in the receive form's local state for an item.
 *
 * Usually `receivedQuantity ?? pickedQuantity`, matching the controlled
 * "accept as-is" default. But a persisted rejection must stay visible: when
 * the stored received quantity is missing or would shadow a rejection
 * (`received > picked - rejected`), derive it from the rejection instead of
 * hiding it behind the picked quantity. Without this, the row reads
 * "Ditolak (auto) 0" while the guard still counts it.
 */
export function receivedQuantityForItem(
  item: Pick<ScmItemRow, "pickedQuantity" | "receivedQuantity" | "rejectedQuantity">,
): number | null {
  const picked = item.pickedQuantity ?? null;
  const received = item.receivedQuantity ?? picked ?? null;
  const storedRejected = item.rejectedQuantity ?? 0;

  if (picked == null || storedRejected <= 0) return received;
  if (received == null || received > picked - storedRejected) {
    return Math.max(0, picked - storedRejected);
  }
  return received;
}

/**
 * How many rows have a rejection that still needs a reason. Drives the
 * disabled "Selesai Review"/"Lanjut ke Review" button and its visible hint.
 */
export function missingRejectionReasonCount(items: ScmItemRow[]): number {
  return items.filter(
    (item) => receiveQuantitiesOf(item).rejected > 0 && !(item.reason ?? "").trim(),
  ).length;
}
