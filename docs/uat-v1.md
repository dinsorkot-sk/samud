# UAT v1 — sales and accounting flow (#23)

> **Scope note.** This is an **AI-run UAT on the developer machine** (Windows 11, Node, embedded PostgreSQL 17
> started by the test harness), run on 2026-12-17 against `main` after #166 (#163) and #167 (#162).
> It is **not** a UAT by sales/accounting staff on the target machine. Staff feedback on the target machine and
> tax-expert sign-off are still outstanding (sign-off status: **not obtained**).

## Environment

- No system PostgreSQL or Docker on this machine. Real-PostgreSQL runs use the harness in
  `packages/engine/test/pg/global-setup.ts` (embedded-postgres; CI uses a `postgres:17` service through
  `SAMUD_TEST_PG_URL`). Each tenant gets its own database.
- Web E2E ran against the built API (`node apps/api/dist/main.js`, PGlite) and built web
  (`apps/web/.output/server/index.mjs`), as in CI.

## Commands and results

| Run | Command | Result |
|---|---|---|
| Staff flow UAT on real PG | `cd apps/api && pnpm exec vitest run -c vitest.pg.config.ts test/pg/uat-sales-accounting-23.test.ts` | 8 / 8 passed |
| API real-PG suite | `cd apps/api && pnpm exec vitest run -c vitest.pg.config.ts` | 10 files, 76 passed |
| API PG-only files (CI list) | `cd apps/api && pnpm exec vitest run test/credit-note-limit-19.test.ts test/postgres.test.ts` | 43 passed, 2 skipped (skips need `SAMUD_TEST_PG_URL`) |
| Engine real-PG suite | `cd packages/engine && pnpm exec vitest run -c vitest.pg.config.ts` | 32 files passed / 2 skipped; 346 passed, 2 skipped (opt-in backup-restore / engine-load probes) |
| Scheduled jobs | `cd apps/api && pnpm exec vitest run test/scheduler-worker.test.ts` | 6 / 6 passed (PGlite) |
| Playwright E2E | `pnpm build`, start API + web, `PLAYWRIGHT_BASE_URL=http://127.0.0.1:3000 pnpm --filter @samud/web test:e2e` | 8 / 8 passed (smoke + staff flow #17) |
| Full API suite (#162 branch, before merge) | `pnpm --filter @samud/api test` | 576 passed, 4 skipped, 0 failed |

## Staff flow walked (real PostgreSQL, `test/pg/uat-sales-accounting-23.test.ts`)

Users: a **sales** user (`th_sales.user`) and an **accountant** (`th_accounting.manager`). Packs: th_accounting
1.13.0, th_product, th_inventory, th_sales 1.14.0.

1. Sales: quotation QT-UAT-001 (2 × 1,000 + VAT 7% = 2,140) → confirm → delivery validated → sale invoice
   `INV/QT-UAT-001` posted (2,140); since #168 posting it creates and posts the tax invoice entry `INV/0001`
   (Dr AR 1120 2,140 / Cr revenue 4100 2,000 / Cr output VAT 2150 140) and links it as `x_move_id`.
2. Accountant: branch 00001 tax invoices `INV/00001/0001`,
   `INV/00001/0002` (separate per-branch sequence, #162).
3. Accountant: customer payment document posted; since #168 this creates and posts its journal entry
   (`x_entry_id`: Dr bank 1110 / Cr AR 1120), which is reconciled against the invoice receivable → tax invoice and
   sale invoice `x_payment_status = paid`.
4. Accountant: credit note `CN/0001` (reason required, CN-NO-REASON enforced); deleting the posted credit note
   is refused (CN-POSTED-LOCKED, #163).
5. Accountant: debit note `DN/0001` with origin invoice and s.82/9 reason (#162).
6. VAT report (ภ.พ.30) by document type: out_invoice 210, out_refund 7, out_debit 14; net output VAT on 2150
   = 217.
7. Trial balance: debit 5,671 = credit 5,671, balance 0.
8. Sales role cannot run accounting transitions on journal entries.

## Findings

| # | Severity | Finding | Action |
|---|---|---|---|
| F1 | Blocking for staff use of sales screens for tax invoices | `th_sales.invoice_post` creates no `x_move`: no tax invoice number, VAT or receivable; posted sale invoice is locked so it cannot be linked afterwards | Fixed in #168 (th_sales 1.14.0) |
| F2 | High | `th_accounting.payment_post` creates no journal entry (`x_move_id` empty); receipts must be booked as entries | Fixed in #168 (th_accounting 1.13.0, entry in `x_payment.x_entry_id`) |
| F3 | Low | A fresh tenant has THB inactive (EUR/USD active); admin must activate THB before setting the company currency | noted (setup step) |

Upgrade note (#168): only invoices and payments posted after the upgrade get an entry automatically. Invoices and
payments posted before it are not back-filled (an accountant may already have booked them by hand, and a back-fill
would double-count); a Settings administrator can link an existing entry to a posted sale invoice (`x_move_id`
stays writable for `base.group_system` after posting).
