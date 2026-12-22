# ERP capability matrix: Sales → invoice → ledger → payment

Date: 2026-11-27 (updated through T6). Readiness summary: [erp-readiness-sales-to-ledger.md](./erp-readiness-sales-to-ledger.md). Supersedes the status columns of
[gap-analysis-odoo.md](./gap-analysis-odoo.md) and [nocode-sales-proof.md](./nocode-sales-proof.md)
for this vertical; those two files are dated snapshots.

Scope: the first vertical in [team/BRIEF.md](../team/BRIEF.md). Odoo is a conceptual reference only.
No jurisdiction is selected yet, so nothing here is a statutory-compliance claim.

> Note (generic engine & starter packs): the earlier T30 engine modules (`uom`, `product`, `account_core`)
> were removed from `@samud/engine`. `apps/api/test/nocode-sales.test.ts` now models products and taxes via
> Studio models, and production business content lives in the data-only starter packs
> (`th-accounting`, `th-product`, `th-inventory`, `th-sales`, `th-purchasing`, `th-crm`) in `apps/api/packs/`
> (see the v0.5 baseline table below).

Legend: **Proven** = a passing test exercises it · **Engine-only** = proven through engine APIs,
not through the HTTP surface a tenant administrator uses · **Gap** = missing or unproven.

## Evidence run (2026-11-27, Node 24.22, PGlite and embedded PostgreSQL 17)

| Suite | Command | Result |
|---|---|---|
| Accounting proof, PGlite | `packages/engine`: `npx vitest run test/accounting-nocode.test.ts` | 9 passed |
| Accounting proof, real PostgreSQL | `packages/engine`: `npx vitest run -c vitest.pg.config.ts test/pg/accounting-nocode.test.ts` | 9 passed |
| Policy primitives + concurrency, real PostgreSQL | `packages/engine`: `npx vitest run -c vitest.pg.config.ts test/pg/policy-*.test.ts test/pg/concurrency.test.ts` | 30 passed |
| T3a + T3b (Thailand) over HTTP, PGlite | `apps/api`: `npx vitest run test/nocode-accounting.test.ts` | 12 passed |
| T3a + T3b (Thailand) over HTTP, real PostgreSQL | `apps/api`: `pnpm test:pg` | 12 passed |
| Sales proof over HTTP, PGlite | `apps/api`: `npx vitest run test/nocode-sales.test.ts` | 15 passed, 1 todo (GAP-ACT-1) |

Environment notes: the API suite needs `turbo run build --filter=@samud/api^...` first (`@samud/engine`
resolves to `dist`). The PostgreSQL suites skip silently unless `@embedded-postgres/linux-x64`'s
`postinstall` (symlink hydration) has run, or `SAMUD_TEST_PG_URL` is set; pnpm blocks that script by
default. The repository declares Node 26; these runs used Node 24.

## Workflow steps

| # | Step | Generic surface | Status | Evidence |
|---|---|---|---|---|
| 1 | Companies, users, groups, partners, currencies, rates | generic model API | Proven (HTTP) | `nocode-sales.test.ts` setup; accounting suite `beforeAll` |
| 2 | Products, UoM, pricelist, taxes | Studio models via generic API (originally T30 engine modules, now removed; packs use `th_product` / `th_accounting`) | Proven (HTTP) | `nocode-sales.test.ts` setup |
| 3 | Sales order + lines model, chatter, tracking | `POST /api/studio/model`, `/studio/field`, `/studio/mixin/attach` | Proven (HTTP) | `nocode-sales.test.ts` "models x_sale_order…" |
| 4 | Access rights and company/own-record rules | `ir.model.access`, `ir.rule` records | Proven (HTTP) | `nocode-sales.test.ts` GAP-ACL-1/GAP-RULE-1 test |
| 5 | Order numbering | `sequence_next` in `defaultExpr` | Proven (HTTP) | `nocode-sales.test.ts` (`SO/<year>/NNNN`) |
| 6 | Line pricing, line tax, order totals | Studio `computeExpr` / server actions (originally `pricelist_price`, `tax_compute` helpers, now removed) | Proven (HTTP) | `nocode-sales.test.ts` quotation test |
| 7 | Confirm / cancel / mark sent | guarded `ir.button` + `update_record`/`multi` | Proven (HTTP) | `nocode-sales.test.ts` state machine |
| 8 | Send quotation email, print PDF as one button | `ir.button` + `mail_template` / `report` server actions | Proven (HTTP) | `apps/api/test/nocode-sales.test.ts` (GAP-ACT-1) |
| 9 | **Sales order → customer invoice** | guarded `multi`: `create_record` with `lines` from `x_line_ids` + `update_record` | Proven (HTTP) | `apps/api/test/nocode-accounting.test.ts` (T3a) |
| 10 | Invoice tax lines → ledger tax account (Thailand: output VAT 7%) | VAT item from `tax_compute` on taxed base items, credited to the company's output-VAT account | Proven (HTTP) | `nocode-accounting.test.ts` T3b: VAT only on taxed lines, VAT reversed by credit notes |
| 11 | Ledger account, move, line models | Studio fields incl. `one2many`, stored monetary compute | Proven (HTTP) | T3a builds them with `POST /api/studio/model` and `/studio/field`; the engine fixture still uses `MetadataStore` |
| 12 | Unique move number and account code per company (I4 key) | Studio `unique`, stored computed composite key | Proven (HTTP) | T3a: `x_name` unique; `x_key = x_code:company` rejects a duplicate account code. Limits: a duplicate error can surface on a write to a dependency model; `copy()` needs new key inputs; an expression that renders empty parts collides |
| 13 | Lifecycle lock, post transition, checks | `ir.lifecycle`, `ir.transition` records | Proven (HTTP) | T3a creates them with the generic `model/:model/create` |
| 14 | Company lock dates (hard/soft, ratchet, writeGroups) | Studio fields on `res.company` + `ir.date.lock` | Proven (HTTP) | T3a lock-date test; field limits in `studio-field-options.test.ts` |
| 15 | Post invoice (I1 balance, I4 numbering, I5 currency, I6 accounts, I7 company) | `transition` action + button | Proven (engine, both DBs) | suite tests I1/I4/I5, I5/I6/I7, I4/I5/I7 |
| 16 | Rollback of failed batch incl. sequence | transition atomicity | Proven (engine, both DBs) | suite "a failed create-and-post rolls back…" |
| 17 | Immutability, reversal (I2) | `ir.lifecycle`, `create_record` + `thenTransition` | Proven (engine, both DBs) | suite I2 tests |
| 18 | Date locks (I3) | `ir.date.lock` | Proven (engine, both DBs) | suite I3 test |
| 19 | Payment entry | `x_payment` document; guarded `multi` creates bank and receivable items, posts the entry, posts the payment | Proven (HTTP) | T3a payment test. No journals, no payment methods, single currency per payment |
| 20 | Reconcile / unreconcile (I8) | `ir.match.rule`, `match`/`unmatch` actions | Proven (engine, both DBs) | suite I8 test |
| 21 | Invoice payment state (paid / partial) back on the invoice | non-stored compute over its reconcilable ledger lines' `x_residual_currency` | Proven (HTTP) | T3a: not_paid → partial → paid → not_paid after unreconcile |
| 22 | Concurrency (parallel post / match / lock edits) | row locks, lock order | Proven per primitive (real PostgreSQL); not on the assembled accounting fixture | `test/pg/policy-transition.test.ts` (two concurrent posts: one number, one skip), `policy-matching.test.ts` (no double consumption, duplicate unmatch), `policy-lifecycle.test.ts` (child writes vs lock transition), `policy-datelock.test.ts` (concurrent ratchet), `concurrency.test.ts` (no_gap sequence) |
| 24 | Thai full tax invoice data and numbering | Studio `x_vat`/`x_branch` on company and partner; `post_th` transition checks `is_digits(x_vat, 13)` and branch; per-type no-gap sequences INV/CN/DN | Proven (HTTP) | T3b; a missing or 12-digit buyer tax ID is refused and rolled back; the number is engine-owned |
| 25 | Credit and debit notes | credit note button copies base items negated with their taxes; posting requires the origin invoice and a reason; debit note created as a document of type `debit` | Proven (HTTP); the cap is proven in the `th_accounting` pack | T3b: CN reverses revenue and VAT and settles the invoice by reconciliation. `apps/api/test/credit-note-limit-19.test.ts` (#19): the notes of one invoice cannot total more than its gross, base or VAT; drafts count; a posted note settles the open receivable up to the amount still due |
| 26 | Customer payment with withholding tax | `x_wht_amount` on the payment; items: bank = amount − WHT, WHT asset, receivable −amount | Proven (HTTP) | T3b: 1,070 invoice paid as 1,040 bank + 30 WHT, invoice paid |
| 23 | End-user UI | — | **Gap** | `apps/web` is a starter page (`app/pages/index.vue`); every proven surface is HTTP or engine |

## Platform gaps carried from the Sales proof (status re-checked)

| ID | Status on `ea47369` | Pointer |
|---|---|---|
| GAP-ACT-1 | Closed: `mail_template` and `report` server actions work via single `ir.button` records | `packages/engine/src/services/actions.ts`; `apps/api/test/nocode-sales.test.ts` |
| GAP-CRON-1 | Closed: `SchedulerWorker` calls `SchedulerService.runDue` per tenant when `SAMUD_SCHEDULER=1` | `apps/api/src/engine/scheduler.worker.ts`; `test/scheduler-worker.test.ts` |
| GAP-AUTH-1 | Closed (T11): admin set/reset password and self-service change over HTTP; emailed invite still open | `engine.controller.ts` `auth/password`, `auth/users/:id/password`; `test/auth.test.ts` |
| GAP-MAIL-2 | Open. Template queue is Settings-only | `packages/engine/src/mail/template.ts` `queue` |
| GAP-REL-2 | Closed: onchange follows relations | `packages/engine/src/orm/recordset.ts` `onchange`; `apps/api/test/nocode-sales.test.ts` |
| GAP-SEARCH-1 (open), GAP-ERR-1 (closed in T11: 422) | Asserted as probes | `nocode-sales.test.ts:269-274` |
| GAP-COMP-1, GAP-O2M-1, GAP-SEQ-1, GAP-PRIM-1, GAP-REL-1, GAP-ACL-1, GAP-RULE-1 | Closed | see the snapshot doc |
| GAP-STUDIO-1 | Closed for this vertical (`default`, `readonly`, `ondelete`, `help`, `index`, `unique`) | `engine.controller.ts` `studioField` |

## What this means for the plan

- The ledger invariants are proven at engine level on both databases, and the untaxed seam Sales
  order → invoice → post → payment → reconcile → invoice status is proven over HTTP only (T3a).
  Thai v1 (VAT 7%, full tax invoice data and numbering, credit/debit notes, WHT on receipts) is proven
  over HTTP (T3b). The HTTP proof also passes on real PostgreSQL (T6). Remaining: a UI,
  and the excluded Thai items (e-Tax Invoice, P.P.30 / P.N.D. filings, WHT certificates, Thai PDF).
  T3b limits: VAT is posted only for lines taxed with the company VAT tax (other taxes, e.g. 0% export,
  post no tax line); the Thai posting button always adds a VAT item, which is zero when no line is
  taxed; the WHT payment button requires a WHT amount above zero; the tax ID format is checked, not its
  check digit; the T3b proof lets a credit note be issued until the invoice is settled, so several drafts are possible (the `th_accounting` pack 1.2.0 is stricter: the notes of one invoice may never total more than the invoice, issue #19);
  the generic T3a buttons are narrowed so they cannot post VAT-company invoices or WHT payments.
- Steps 12 and 14 are now available over HTTP (Studio `unique`; Studio fields on `res.company`,
  user decision 2026-11-27). The accounting proof still has to be rebuilt over HTTP to use them.
- Step 23 means "user-facing" currently means HTTP API; any UI claim needs separate scope.

## Module parity vs Odoo 18 (v0.5 baseline, 2026-12-06)

> Baseline refresh (`V05-T1`). Reflects `apps/api/packs/`, `apps/web/app/pages/`, `apps/api/src/engine/`, and `packages/engine/src/` as of 2026-12-06. Percentages are functional scope estimates against Odoo 18 Community.

| Module / Area | SAMUD Surface (observed) | Est. % vs Odoo 18 CE | Key Gaps (target version) |
|---|---|---|---|
| Engine Core (ORM, ACL, Rules, Workflow, NX-Expr) | `packages/engine/src/`: metadata ORM, domain compiler, QuickJS `NX-Expr`, ACL/record rules, lifecycle/transitions, `ir.cron`, `ir.automation`, `ir.actions.server`, `ir.button` (`lock_records`), `read_group` | ~55% | Scheduled/automation depth, report/print designer, FIFO/AVCO generic primitives (v0.6–v0.7) |
| Dynamic UI & Studio | `apps/web/app/`: List, Kanban, Pivot, Graph, Form views; `/studio/models`, `/studio/views`, `/studio/copilot`, `/studio/marketplace`; Command Palette, Chatter, Attachments | ~50% | Custom report designer, offline POS view type, website builder (v0.7, v0.9, v1.0) |
| Multi-Tenant SaaS, Auth & Portal | `apps/api/src/engine/`: PGlite/PostgreSQL per tenant, TOTP 2FA, API keys, `/platform/tenants`, Ed25519 `NX1.*` licensing, `/portal`, backup/restore | ~65% | Multi-tenant load test & security audit (v1.0) |
| Accounting (`th_accounting`) | `apps/api/packs/th-accounting.json` (143 steps: `x_account`, `x_move_full`, `x_move`, `x_move_line`, `x_move_link`, `x_payment`; VAT 7%, WHT, INV/CN/DN/PAY sequences, reconciliation) | ~20% | Double-entry fiscal periods/lock dates UI, Trial Balance / P&L / BS, ภ.พ.30 / ภ.ง.ด.3/53, bank statement import (v0.5) |
| Product Catalog (`th_product`) | `apps/api/packs/th-product.json` (`x_uom`, `x_tax`, `x_product_template`, `x_product`, `x_product_attribute`, `x_product_attribute_value`; install order: `th_accounting` > `th_product` > `th_inventory` > `th_sales` / `th_purchasing` > `th_crm`) | ~20% | Pricelist rules UI, barcode/packaging, product cost restriction tightened by `th_inventory` |
| Sales (`th_sales`) | `apps/api/packs/th-sales.json` (46 steps: `x_sale_order`, `x_sale_order_line`) | ~15% | Product variants, pricelists, UoM, quote PDF & portal sign/accept, delivery link (v0.6) |
| CRM (`th_crm`) | `apps/api/packs/th-crm.json` (39 steps: `x_crm_stage`, `x_crm_lead`) | ~15% | Lead scoring, activity automation, opportunity-to-quotation flow (v0.6) |
| Purchasing (`th_purchasing`) | `apps/api/packs/th-purchasing.json` (48 steps: `x_purchase_order`, `x_purchase_order_line`) | ~15% | RFQ→PO→Receipt→Bill, 3-way match (v0.6) |
| Inventory (`th_inventory`) | `apps/api/packs/th-inventory.json` (69 steps: `x_stock_location`, `x_stock_picking`, `x_stock_move`) | ~15% | Multi-warehouse, FIFO/AVCO valuation, lots/serials, reorder rules (v0.6) |
| Integrations & Data Transfer | `apps/api/src/engine/`: `data-transfer.controller.ts`, `xlsx-import.ts`, `webhook-delivery.ts`, `report-pdf.service.ts` | ~25% | Mapped CSV/XLSX import-export UI, e-Tax Invoice RD connector (v0.7) |
| HR & Thai Payroll (`th_hr`, `th_payroll`) | Not yet implemented | 0% | Employees, leave, attendance, SSO/PND1/PND1Kor payroll (v0.8) |
| Projects & Timesheets (`th_project`) | Not yet implemented | 0% | Projects, tasks, timesheets, billing (v0.8) |
| POS & Manufacturing (`th_pos`, `th_mrp`) | Not yet implemented | 0% | Offline POS, BoM, work centers, MRP (v0.9) |
| Website / eCommerce / Helpdesk / Marketing | Not yet implemented | 0% | Site builder, shop, payment gateways, tickets/SLA, email campaigns (v1.0) |
| **Overall Weighted Parity** | Platform ~55%, Business Packs ~15–20%, Missing Modules 0% | **~15–20%** | Target **~25%** at v0.5 → **~75%+** at v1.0 |
