import { describe, expect, it } from "vite-plus/test";
import type { ScmItemRow } from "./ScmItemTable";
import {
  missingRejectionReasonCount,
  receiveQuantitiesOf,
  receivedQuantityForItem,
} from "./receive-quantities";

function item(overrides: Partial<ScmItemRow> = {}): ScmItemRow {
  return {
    id: "item-1",
    ingredientId: "ing-1",
    ingredientName: "Wijen",
    stockUnit: "gr",
    quantity: 100,
    readyQuantity: 100,
    pickedQuantity: 100,
    receivedQuantity: 100,
    rejectedQuantity: null,
    caDecision: "approved",
    baDecision: "pending",
    unitPrice: null,
    reason: null,
    ...overrides,
  };
}

describe("receiveQuantitiesOf", () => {
  it("derives the rejected quantity from picked - received", () => {
    expect(receiveQuantitiesOf(item({ receivedQuantity: 60 }))).toEqual({
      picked: 100,
      received: 60,
      rejected: 40,
    });
  });

  it("defaults an untouched received quantity to the picked quantity", () => {
    expect(receiveQuantitiesOf(item({ receivedQuantity: null }))).toEqual({
      picked: 100,
      received: 100,
      rejected: 0,
    });
  });

  it("never reports a negative rejection", () => {
    // Old/corrupt rows can hold received > picked; the server refuses that
    // combination, so the display must not show a negative "Ditolak".
    expect(receiveQuantitiesOf(item({ pickedQuantity: 50, receivedQuantity: 80 })).rejected).toBe(
      0,
    );
  });
});

describe("receivedQuantityForItem", () => {
  it("keeps a consistent receive pair untouched", () => {
    expect(receivedQuantityForItem(item({ receivedQuantity: 40, rejectedQuantity: 60 }))).toBe(40);
  });

  it("does not touch rows without a persisted rejection", () => {
    expect(receivedQuantityForItem(item({ receivedQuantity: null, rejectedQuantity: null }))).toBe(
      100,
    );
  });

  it("regression: a persisted rejection can never be hidden behind the picked default", () => {
    // The client's dead "Selesai Review" (2026-12-09): the stored row was
    // received=100, rejected=40, reason=null. The row rendered
    // "Ditolak (auto) 0" (picked - received) while the reason guard read
    // rejectedQuantity=40, so the button stayed disabled with nothing on
    // screen to fix.
    const stored = item({ receivedQuantity: 100, rejectedQuantity: 40, reason: null });

    expect(receiveQuantitiesOf(stored).rejected).toBe(0);

    const shown = { ...stored, receivedQuantity: receivedQuantityForItem(stored) };
    expect(shown.receivedQuantity).toBe(60);
    expect(receiveQuantitiesOf(shown).rejected).toBe(40);
    expect(missingRejectionReasonCount([shown])).toBe(1);

    // Once the BA states the reason, the guard releases the button.
    expect(missingRejectionReasonCount([{ ...shown, reason: "kemasan rusak" }])).toBe(0);
  });
});

describe("missingRejectionReasonCount", () => {
  it("counts only rejected lines with a blank reason", () => {
    const rows = [
      item({ id: "a", receivedQuantity: 100 }),
      item({ id: "b", receivedQuantity: 60 }),
      item({ id: "c", receivedQuantity: 60, reason: "rusak" }),
      item({ id: "d", receivedQuantity: 60, reason: "   " }),
      item({ id: "e", receivedQuantity: 0, reason: "tidak jadi" }),
    ];

    expect(missingRejectionReasonCount(rows)).toBe(2);
  });
});
