// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vite-plus/test";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import DashboardFilterBar from "#/components/dashboard/DashboardFilterBar";

afterEach(cleanup);

function renderBar(onFromChange = vi.fn()) {
  render(
    <DashboardFilterBar
      period="custom"
      from="2026-11-06"
      to="2026-11-25"
      branches={[]}
      showBranchFilter={false}
      dateLabel="6 Nov – 25 Nov 2026"
      isFetching={false}
      onPeriodChange={() => {}}
      onFromChange={onFromChange}
      onToChange={vi.fn()}
      onBranchChange={vi.fn()}
      onRefresh={vi.fn()}
    />,
  );
  return { onFromChange };
}

describe("DashboardFilterBar date range", () => {
  it("exposes a typable text field instead of a calendar-only date input", () => {
    renderBar();
    const from = screen.getByLabelText<HTMLInputElement>("Dari");
    const to = screen.getByLabelText<HTMLInputElement>("Sampai");
    expect(from.type).toBe("text");
    expect(to.type).toBe("text");
    expect(from.value).toBe("06/11/2026");
    expect(to.value).toBe("25/11/2026");
  });

  it("passes a typed date through as canonical ISO for the URL", () => {
    const { onFromChange } = renderBar();
    fireEvent.change(screen.getByLabelText("Dari"), { target: { value: "07/11/2026" } });
    expect(onFromChange).toHaveBeenCalledWith("2026-11-07");
  });
});
