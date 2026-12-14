# Thermal printing goes through the Cleanter HTTP bridge

## Context

The POS prints four documents: the customer receipt (struk), the
pre-checkout bill, the pre-payment checker, and the SCM invoice. All four were
built as HTML documents opened in a popup and handed to `window.print()`. That
works on a desktop, where the browser can reach an installed printer. The
client runs the POS on an **Android tablet** with a **Bluetooth thermal
printer**, and that path does not work there:

- Android's print dialog has no route to a thermal ESC/POS printer, so the
  print preview either offers nothing sensible or sends a scaled A4 page.
- Web Bluetooth cannot substitute: it speaks Bluetooth **LE**, while thermal
  receipt printers are Bluetooth **Classic (SPP)**. The browser has no API for
  SPP at all, and none is coming.

So the failure was never in the receipt layout — it was in the transport. Some
native layer has to own the Bluetooth connection, and the page has to reach it
somehow.

## Decision

**Print thermal documents through Cleanter, an Android app that runs a
localhost-only HTTP bridge, and keep the browser print dialog as the fallback.**

1. `src/lib/print-bridge.ts` is the whole transport: a `POST` of a JSON
   document to `http://localhost:9100/print`. Cleanter converts the content
   blocks into ESC/POS bytes and sends them to a printer already paired in
   Android settings. No SDK, no driver, no cloud; the page never touches
   Bluetooth itself. A refused connection (nothing listening) is the normal
   desktop case, and `/print` uses a long timeout so a slow print head can
   never be mistaken for "no bridge".
2. Layouts are built as **content blocks** — `text`, `row`, `divider`,
   `feed` — in `src/lib/pos-print.ts`, because a roll of paper has no page to
   style. `row` lets Cleanter pad the columns; we only supply content, and we
   supply it **already wrapped** to the printable width (48 characters at
   80mm, 32 at 58mm). Clipping is not an option: a print head stops at the
   paper edge and Cleanter marks the overflow with an ellipsis, so a menu
   called "Combo Hemat C (Caramel + Free Pork + Extra Teh)" would reach the
   kitchen as "Combo Hemat C (Crum...". Text is therefore wrapped on word
   boundaries into one block per line, and a `row` whose label and value
   cannot share a line wraps the label and keeps the value flush-right on the
   last line.
   Receipt, bill and checker go on 58mm, matching the existing 57mm HTML page;
   the invoice goes on 80mm, since a four-column A4 invoice cannot be squeezed
   onto 58mm — each item becomes a name line plus a quantity/total line.

   Two typographic rules apply to all of them. **Add-ons print at the same size
   as their item**, distinguished by the absence of bold rather than by a
   smaller font: a thermal head has no antialiasing, so half-height glyphs under
   full-height ones are markedly harder to read, and the item is the thing that
   needs the weight. **Every document feeds a blank tail** before the cut
   (`PULL_TRAILER_FEED_LINES`). The cut lands a few millimetres past the tear
   bar, so a receipt trimmed to its last printed line has to be pulled off the
   slot by hand and a short one tears while still partly inside the printer.

3. **Bridge first, browser dialog second.** `printReceipt`, `printBill`,
   `printChecker` and `printSCMInvoice` now await `printViaBridge` and fall
   back to the unchanged HTML popup only when the call never connected. When
   Cleanter answers `503` (printer off, out of paper, Bluetooth off) the app
   does **not** fall back: the browser dialog cannot print either, and opening
   it would invite the cashier to press print again. Instead the toast shows
   Cleanter's own `fix` sentence, which is written for the person at the
   counter. A **timeout** is not "never connected" either: the job may still
   be on the tablet, so the app reports it and leaves the browser dialog shut
   rather than printing a second receipt.
4. `printSuratJalan` stays on the A4 browser path — it is a delivery document
   printed on office paper, not a roll.

**The checker carries no money.** `printChecker` is the bill's header, the
bill's opening rows, and the bill's items — with no price column, no totals and
no sign-off. It takes no money fields at all, rather than hiding them, so
nothing on a slip that leaves the counter can be used to quote a price off. The
one place the two documents differ in wording is the title: the bill leads with
`BELUM DIBAYAR / UNPAID` to mark itself as not a receipt, and the checker leads
with `CHECKER` to name its purpose. Both say the same thing about the money;
only one of them has any.

The constraint the client owns: the bridge and the web app must run on the
**same tablet**, because Cleanter binds to `localhost`. Nothing in the app
depends on Cleanter being present — a browser without it gets exactly today's
behaviour.

## Consequences

- Tablet + Bluetooth Classic printer now prints directly, with no cloud
  service, no tablet app integration work per document, and no Wi-Fi.
- The two layouts per document (blocks and HTML) are now maintained in
  parallel, in the same file. That is the cost of keeping the desktop fallback.
- HTTPS works, but only after the cashier grants **Local Network Access**.
  Chrome 142+ (enforced from 150; the enterprise opt-out was removed in 156)
  treats a public `https://` page calling `http://localhost` as a
  public→loopback request. Cleanter 1.1.0+ answering the old Private Network
  Access preflight is necessary but no longer sufficient: the browser also
  requires the `loopback-network` permission, shown on Android as **Apps on
  device** ("… wants to access other apps and services on this device"). The
  first request must come from a tap; a page-load request is refused without
  asking, and a denial is sticky per origin. On unmanaged tablets each tablet
  grants it once; on managed fleets, allow the POS origin with
  `LoopbackNetworkAllowedForUrls`.
- The app treats that permission as a first-class print failure, not as "no
  bridge". `printViaBridge` returns `permission` and `timeout` separately from
  `unavailable`, and neither opens the browser dialog. `runPrintJob` explains
  Chrome's prompt while it is open and, when the permission is denied, tells
  the cashier where to reset it. Only a refused connection (desktop, no
  Cleanter) takes the browser path.
- iPadOS is not covered. It has no Bluetooth Classic API for the browser and no
  equivalent bridge app; if a client shows up with an iPad, it needs a
  networked printer or a different transport.
- The fallback draws to the **print head**, not to the roll. A 58mm roll is
  48mm of head, so the HTML documents are 48mm wide with
  `box-sizing: border-box`. Built at the roll's 57mm they printed their
  right-hand column off the edge of the paper: the price column vanished and
  "Rp 35.000" arrived as "Rp 3". The page uses one sans-serif monospace at 11px
  with `-0.1em` tracking: 11px matches the thermal glyph height, and the
  negative tracking condenses the 0.6em advance to 0.5em so 32 characters
  still fit the 48mm head. It keeps the same `1x Name` item line and
  3-character add-on indent as the thermal document, and it prints **no logo**:
  the thermal path has none, and an image would hold `window.print()` until it
  loaded. The on-screen warning (`reportBrowserFallback`) is now the tell that
  a branch is stuck on the fallback, so the problem stays visible instead of
  quietly printing narrower receipts.
- Not yet done: the logo is dropped on thermal prints. Embedding it would mean
  rasterising a PNG into the payload and a thermal head renders transparency as
  a black block unless the image is pre-flattened and dithered — worth doing
  only if the client cares.
- Tests in `src/lib/pos-print.test.ts` assert the posted payload (paper width,
  cut, reference, block order, HPP hiding) and the fallback contract, so a
  layout regression fails loudly instead of producing unreadable receipts. A
  shared `expectFitsPaper` helper asserts the invariant behind this decision
  for both roll widths — no block may exceed the printable width, and no
  printed string may contain an ellipsis.
