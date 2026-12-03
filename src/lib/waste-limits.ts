/**
 * Guardrails for implausibly large waste entries.
 *
 * One 980-pack dish-soap entry became Rp9.8M at Pucang, and a 1,500ml Super Pel
 * row was valued at Rp24M by a bad unit cost. The server rejects either shape
 * unless the caller sets `confirmLargeWaste`, and the form asks the operator to
 * check the quantity/value first.
 */
export const LARGE_WASTE_QUANTITY = 50;
export const LARGE_WASTE_VALUE = 1_000_000;
