// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vite-plus/test";
import { cleanup, render, screen } from "@testing-library/react";
import { ScmItemTable, type ScmItemRow } from "./ScmItemTable";

afterEach(cleanup);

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

/**
 * The table renders the mobile cards and the desktop table at once (CSS
 * hides one), so assertions use getAllBy* where both trees match.
 */
describe("ScmItemTable ba-receive — rejection reason", () => {
  it("marks a rejected line whose reason is still blank", () => {
    const { container } = render(
      <ScmItemTable mode="ba-receive" items={[item({ receivedQuantity: 60 })]} />,
    );

    expect(screen.getAllByText(/Wajib diisi/).length).toBeGreaterThan(0);
    expect(container.querySelectorAll('input[aria-invalid="true"]').length).toBeGreaterThan(0);
    expect(
      screen.getAllByPlaceholderText("Alasan penolakan (wajib jika ada barang ditolak)"),
    ).toHaveLength(1);
  });

  it("leaves a rejected line with a reason unmarked", () => {
    const { container } = render(
      <ScmItemTable
        mode="ba-receive"
        items={[item({ receivedQuantity: 60, reason: "kemasan rusak" })]}
      />,
    );

    expect(screen.queryByText(/Wajib diisi/)).toBeNull();
    expect(container.querySelectorAll('input[aria-invalid="true"]')).toHaveLength(0);
  });

  it("leaves a fully received line unmarked", () => {
    const { container } = render(
      <ScmItemTable mode="ba-receive" items={[item({ receivedQuantity: 100 })]} />,
    );

    expect(screen.queryByText(/Wajib diisi/)).toBeNull();
    expect(container.querySelectorAll('input[aria-invalid="true"]')).toHaveLength(0);
  });
});
