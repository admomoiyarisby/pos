/**
 * Pencatatan Manual expense buckets.
 *
 * `operational_expenses.category` is free text: the Finance form writes
 * Gaji/ListrikAir/Wifi/Sewa/Operasional, Waste writes "Biaya Operasional",
 * and older rows use Perbaikan/Gas/Air/Listrik/Transport/ATK. The summary must
 * bucket all of them, not just the few names it happened to read before.
 */
export type ExpenseBucket = "Gaji" | "ListrikAir" | "Wifi" | "Sewa" | "Operasional";

const LISTRIK_AIR = new Set(["ListrikAir", "Listrik", "Air"]);

export function classifyExpenseCategory(category: string): ExpenseBucket {
  const value = category.trim();
  if (value === "Gaji") return "Gaji";
  if (LISTRIK_AIR.has(value)) return "ListrikAir";
  if (value === "Wifi") return "Wifi";
  if (value === "Sewa") return "Sewa";
  return "Operasional";
}
