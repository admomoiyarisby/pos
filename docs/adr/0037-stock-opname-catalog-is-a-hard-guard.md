# 0037 — Stock Opname scope is a hard catalog guard

## Context

ADR 0023 first made the count sheet the branch catalog, then widened it to a
union:

```
SO lines = branch catalog UNION { countable, not Deleted, held at this branch }
```

Out-of-catalog lines stayed on the sheet with a `di luar katalog` marker, a
banner, and a link to fix the ingredient flag. A counter saw an ingredient the
branch's own catalog did not name — _Saringan Teh_ (SR001) at an outlet being
the reported case — and was told to count it anyway. The marker was advisory;
the line was real, submitted, approved and realized like any other.

The marker was also incomplete. It was computed from `is_branch_visible` alone,
so an item flagged TRUE but excluded by the `ingredient_branches` allow-list
appeared on the sheet with no marker at all. A warning that cannot name every
out-of-catalog line is not a guard.

## Decision

**The branch catalog is a hard gate on Stock Opname, on both reads and writes.**

1. `triggerStockOpnameCore` keeps only catalog lines for an Outlet: the flag
   gate AND the allow-list, plus `countable` and the tombstone exclusion.
   Central branches keep every countable, active ingredient. Stock the branch
   happens to hold outside the catalog is not added.
2. `stockOpnameCatalogItemIds(soId, branchId)` is the one definition of which
   lines of an _existing_ sheet are in scope. It resolves against the **current**
   catalog, not the trigger snapshot. The detail, printout, submit, recount,
   approval preview, variance notifications and realize all use it. An
   ingredient flagged off after the trigger disappears from every one of them
   at once, so a hidden line can never move stock.
3. The soft marker is gone: no banner, no per-row badge, no `perbaiki tanda`
   link, no `[di luar katalog]` print suffix, no trigger-modal gap warning.
4. Write-side catalog warnings on Mutasi transfers and delivery notes stay
   advisory (ADR 0023 §"Warn, never block"). Those movements can be legitimate
   "stock awal" corrections; refusing them would stop real work. The hard gate
   applies to the count sheet, not to receiving stock.

This supersedes ADR 0023 §"The sheet counts what the branch holds" and its
`outsideBranchCatalog` marker. The snapshot decision itself stands for
quantities: `systemStock`, `physicalStock` and `variance` are still what the
trigger and the counter wrote, not live master data.

## Consequences

- An ingredient flagged out of an Outlet's catalog is absent from new sheets
  and from sheets triggered before the flag was changed. Its stock at that
  branch is untouched by realize, so a previously counted line cannot silently
  adjust inventory after it was hidden.
- The count sheet again has strict parity with the branch catalog:
  `SO lines = branch catalog ∩ { countable, status <> 'Deleted' }`. The
  allow-list half is now enforced too, closing the known edge ADR 0023 left
  open.
- A branch can still physically hold out-of-catalog stock. That disagreement is
  reported by the ingredient-master gap panel and by the write-side warnings,
  not on the count sheet. Fixing it means adding the ingredient to the branch
  catalog, then triggering a new sheet.
- Existing approved sheets whose out-of-catalog lines were already realized
  keep whatever stock those realizations wrote. This change does not replay or
  reverse ledger rows; it only refuses to apply those lines from now on.
- `getInventory` still has `includeNonCatalog`: availability reads must show
  stock the branch physically holds (a stocked item hidden from the catalog is
  still sellable). "What a branch counts" and "what a branch holds" remain two
  facts — only the counting side became strict.

## References

- ADR 0023 (branch catalog, snapshot quantities, write-side warnings) — this
  decision supersedes its union and marker sections.
- `src/lib/server/branch-catalog.ts` — the shared catalog clause and the SO
  visibility helper.
