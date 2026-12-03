import { describe, expect, it } from "vite-plus/test";
import { classifyExpenseCategory } from "#/lib/expense-categories";

describe("classifyExpenseCategory", () => {
  it("maps every operational category into the operational bucket", () => {
    expect(classifyExpenseCategory("Operasional")).toBe("Operasional");
    expect(classifyExpenseCategory("Biaya Operasional")).toBe("Operasional");
    expect(classifyExpenseCategory("Perbaikan")).toBe("Operasional");
    expect(classifyExpenseCategory("Gas")).toBe("Operasional");
    expect(classifyExpenseCategory("Transport")).toBe("Operasional");
    expect(classifyExpenseCategory("ATK")).toBe("Operasional");
  });

  it("keeps fixed costs in their own buckets", () => {
    expect(classifyExpenseCategory("Gaji")).toBe("Gaji");
    expect(classifyExpenseCategory("ListrikAir")).toBe("ListrikAir");
    expect(classifyExpenseCategory("Listrik")).toBe("ListrikAir");
    expect(classifyExpenseCategory("Air")).toBe("ListrikAir");
    expect(classifyExpenseCategory("Wifi")).toBe("Wifi");
    expect(classifyExpenseCategory("Sewa")).toBe("Sewa");
  });

  it("trims free-text categories", () => {
    expect(classifyExpenseCategory("  Sewa  ")).toBe("Sewa");
  });
});
