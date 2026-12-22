# Thai tax checklist for the accounting pack

Items a Thai tax expert has to confirm before the features below are called compliant (issue #21). This file only holds the items raised by issue #19 so far; add the other areas (VAT, withholding tax, e-Tax Invoice) here.

What the product does for #19 (th_accounting pack 1.2.0):

- The credit notes of one tax invoice (draft and posted) may not total more than the invoice: gross, amount before VAT and VAT are each checked to the satang, whatever the payment state. TC-10 and TC-11 below are the legal basis questions behind this rule and are **unverified**.
- A credit note must name its original invoice and a legal reason before it is posted (TC-2, TC-3). The reason list follows s.82/10 as paraphrased in TC-2; whether it is complete (Announcement No. 82) is **unverified**.
- A posted credit note cannot be cancelled, deleted or reversed (TC-9, TC-12, Q5).
- A credit note may only carry amount-before-VAT, VAT and customer-receivable lines, and the receivable must equal base plus VAT exactly, and no receivable line may be a debit (a hidden debit and credit pair would leave an extra open customer credit); it is checked when the note is posted (`[CN-LINES]`).
- A credit note dated before its original invoice is refused (`[CN-DATE]`, dates compared as YYYY-MM-DD) on create, on every write while it is a draft and when it is posted; a note already posted is not re-checked, so older posted notes stay writable. Q9 below remains open for Thai tax expert confirmation.
- A vendor credit note (`in_refund`) with an original must reference a posted vendor bill with the same company, vendor and currency (`[CN-NO-ORIGIN]`, `[CN-ORIGIN-TYPE]`, `[CN-ORIGIN-MISMATCH]`); checked on create, while draft and when posted, not on later writes of posted notes.
- Built in #162: the one-month warning (TC-4), the print layouts (TC-3, TC-5), debit note rules, branch numbering, tax ID check, THB amounts. Not built yet: a debit-note-aware limit (Q3), VAT rounding for a closing note (Q6), foreign currency VAT (Q7).

## Known limits of the credit note rules (pack 1.2.0)

Accepted gaps after review of issue #19. None is hidden by a test; each is listed so the expert and the next developer see it.

1. **Note date vs invoice date (Q9):** resolved in `#105` — a credit note dated before its original invoice is refused (`[CN-DATE]`). Q9 remains open for Thai tax expert confirmation (#21).
2. **One-month warning (TC-4):** resolved in #162 as a warning (`x_issue_window_warning`), not a block.
3. **Remaining creditable amount:** the user sees it only inside the error text of a refused note, not as a field or on the form.
4. **Closing note VAT (Q6):** when the last note closes the invoice, its VAT is not adjusted for satang rounding; the user may have to enter 1 satang by hand.
5. **Posted note lock (AC-17), decided in #155:** cancelling a posted credit note (`out_refund` or `in_refund`) is refused with `[CN-POSTED-LOCKED]`; the pack check runs inside the Cancel action (the Cancel button is offered on posted credit notes so the check can answer) before the engine state transition. Deleting a posted note is refused with the same code by an `on_unlink` automation (`th_accounting.credit_note_posted_unlink`), which runs before the engine lifecycle guard (ADR 0007, #163); the guard still refuses deleting any other posted move. A correction is made with a new document, never by cancelling the note.
6. **Error code precedence, decided in #155:** when one change breaks several credit note rules, the first failing check wins, structural checks before amounts: `CN-NO-ORIGIN` > `CN-ORIGIN-TYPE` > `CN-ORIGIN-MISMATCH` > `CN-AMOUNT` > `CN-FULLY-CREDITED` > `CN-LIMIT-GROSS` > `CN-LIMIT-BASE` > `CN-LIMIT-VAT` (`CN-TOO-MANY-NOTES` is checked after the origin checks and before the amounts). Rules that run in separate automations or post constraints (for example `CN-NO-REASON`, `CN-LINES`, `CN-DATE`) are independent; the one that runs first in the save or post reports, so callers must not rely on their order relative to each other. Rationale: a note with a wrong origin has no meaningful amount limit, so the origin error is the actionable one.
7. **Legacy notes:** credit notes created before 1.2.0 have no original invoice. They are not counted against any invoice, so an invoice that already has such a note can still be credited up to its full value. They cannot be back-filled, because the lifecycle freezes posted notes. A legacy draft can get its original set once, then it is checked like a new note. Legacy notes can still be edited and reconciled as before.
8. **Original cannot be changed:** once a credit note has an original invoice, nobody (administrator included) can change or clear it; cancel the draft and create a new note.
9. **Notes per invoice:** at most 600 draft and posted credit notes per invoice (`[CN-TOO-MANY-NOTES]`), because the script sandbox reads at most 1000 rows per run.
10. **Concurrency:** two users posting notes for the same invoice at the same moment are serialised by a row lock on the invoice. The PGlite suite runs single-connection; a real-PostgreSQL concurrency test is in `credit-note-limit-19.test.ts` (runs when `SAMUD_TEST_PG_URL` or `DATABASE_URL` is set).
11. **Copying:** copying an invoice does not copy its credit notes (`x_credit_note_ids` is not copied); copying a credit note copies its original link and is checked like any new note.

## Credit notes (ใบลดหนี้): limit per invoice (issue #19)

Each row: item, source, status, date checked 2026-12-12. "Verified" means the page on rd.go.th was read through a fetch agent. For statutes only a structured paraphrase was read, not a verbatim quote, so the expert must read the original before sign-off. Nothing here is legal advice.

| ID | Item | Source | Status |
|---|---|---|---|
| TC-1 | Seller deducts the VAT on a credit note from output tax in the tax month the credit note is issued. A registered buyer deducts the same VAT from input tax in the month it receives the note. | Revenue Code s.82/10, https://www.rd.go.th/5206.html (ss.80-82/18, page updated 30-10-2023) | verified (paraphrase) |
| TC-2 | Credit note is allowed only for these events: goods price reduced (defect, damage, shortage, price stated too high, or other cause set by the Director-General); the same for services; goods returned (defective, not as sampled or described, or other cause set by the Director-General); service contract terminated on grounds set by the Director-General. | s.82/10(1)-(4), https://www.rd.go.th/5206.html; extra causes under Director-General Announcement No. 82 (cited in https://rd.go.th/23427.html and found via https://rd.go.th/44639.html) | s.82/10: verified (paraphrase). Announcement No. 82 content: unverified (cited second-hand, text not read) |
| TC-3 | Credit note shows (1) the word "ใบลดหนี้" (2) issuer name, address, tax ID (3) buyer name and address (4) date (5) original invoice number and book number, original value, correct value, difference, and VAT on the difference (6) short explanation of the cause (7) other items set by the Director-General. Item (5) is the only legal basis for "the note cannot exceed the invoice". | s.86/10, https://www.rd.go.th/5208.html (ss.85-86/14, page updated 16-09-2025) | verified (paraphrase). The conclusion that the total of all notes cannot exceed the original value is a derivation by the requirements author, not express text: unverified as an express rule |
| TC-4 | Issue the credit note in the tax month the event occurs; if that is impossible, in the following month. | s.86/10 lead paragraph, https://www.rd.go.th/5208.html; ruling กค 0811(กม)/พ.279 (23 Feb 1999), https://rd.go.th/23427.html | verified |
| TC-5 | Extra required content (buyer tax ID and branch / head office, e-document statement) for credit notes set by Director-General Announcements No. 195 and No. 201. | https://www.rd.go.th/48267.html (No. 195, updated 13-01-2023), https://www.rd.go.th/27984.html (No. 201, signed 26 Dec 2556); procedure order ป.80/2542, https://www.rd.go.th/3574.html | verified that the pages exist and what they add; the full field list is unverified (not read in full) |
| TC-6 | A credit note without the word "ใบลดหนี้" (for example "ใบหักหนี้") is incomplete; the issuer is liable under s.90(12); a registered buyer can still deduct input VAT in the month received. | RD ruling, https://rd.go.th/23757.html | verified at summary level (page read by search result only, not by full fetch): treat as unverified until the expert reads it |
| TC-7 | A discount that is not a s.82/10 event (volume-target rebate) cannot be issued as a s.86/10 credit note. If issued, the issuer pays the VAT on it (s.86/13) and a penalty of twice the VAT (s.89(6)). A commercial credit document is allowed. | RD ruling กค 0811/พ.7827 (25 Dec 2000), https://rd.go.th/24192.html | verified |
| TC-8 | Wrong price entered ("ลดหนี้เนื่องจากออกราคาขายผิด") was held not to be a s.82/10 cause in one ruling; a return between VAT-registered traders under a trade agreement was held to be a cause in another. Cause text must match the real cause. | https://rd.go.th/28152.html (0702/4334, 27 May 2016); https://rd.go.th/31026.html (0706/พ./2067, 10 Mar 2006) | read through fetch-agent summary only; unverified in detail. Note: s.82/10(1) as paraphrased above lists "price stated too high" as a cause, so these two rulings must be reconciled by the expert (Q10) |
| TC-9 | A second credit note for the same invoice and same event is a duplicate and not allowed. A debit note cannot be used to cancel a wrongly issued credit note (s.82/9). | RD ruling กค 0811/พ.09142 (2 Sep 1999), https://rd.go.th/23714.html | verified as a statement of that ruling; the rulings date from 1999-2000, so whether they still reflect current practice is unverified |
| TC-10 | Total of credit notes per invoice cannot exceed the original invoice value (this issue's rule). | No express text found in s.82/10, s.86/10 or the rulings read | unverified. Needs expert confirmation (Q1) |
| TC-11 | A credit note is not limited by payment state; refund of money is outside the tax document. | s.82/10 has no payment condition (paraphrase). RD site search found no ruling on a partly paid invoice (search run 2026-12-12) | unverified (absence of a ruling is not proof) |
| TC-12 | The credit note is treated as a tax invoice for numbering and record rules (s.86/4 paragraph 2), so the gap-free numbering and immutability rules for tax invoices also apply. | s.86/10 closing paragraph, https://www.rd.go.th/5208.html | verified (paraphrase) |

Checked on: 2026-12-12, at rd.go.th. Statute pages shown with their "page updated" dates. Please also compare with the Revenue Code in the Royal Gazette (ratchakitcha) before sign-off; It was not checked.

## Open questions for the Thai tax expert (#21, do not block development)

- Q1. Is there an express legal limit that credit notes in total cannot exceed the original tax invoice value? If not, is the product limit (original gross, base and VAT) acceptable as a control?
- Q2. After one credit note for an event, can a second credit note for a different event on the same invoice be issued? How should the system prove "different event"?
- Q3. After a debit note (s.82/9) raises the invoice value, may credit notes exceed the original invoice amount up to "original plus debit notes"?
- Q4. When the buyer has paid in full or in part, is a credit note with the customer refunded or offset later acceptable, or does the Revenue Department expect the refund to be done at the same time? Is the recommended rule (limit = original gross regardless of payment) acceptable?
- Q5. How should a wrongly issued posted credit note be corrected (cancel with buyer's return of the document, new credit note, reversal)? Ruling พ.09142 forbids a debit note for this. Meanwhile the system refuses to cancel or reverse a posted note.
- Q6. Closing-note VAT rounding (R6): may the last note take the remaining VAT of the invoice when the base is fully credited?
- Q7. Foreign-currency invoice: which exchange rate converts the credit note VAT to baht (original invoice rate, or note date rate)? What if baht VAT differs by a satang?
- Q8. Invoice paid net of withholding tax: how does a credit note interact with the WHT certificate already issued? (WHT is v1-out of scope, but the expert should note it for the next round.)
- Q9. May a credit note be dated before the original invoice date? (Proposed: no.)
- Q10. Reconcile s.82/10(1) "price stated too high" with ruling 0702/4334, which refused "wrong price" as a cause. Which wording of the reason list is safe to ship?
- Q11. Which events can be accepted as "other cause set by the Director-General" (Announcement No. 82) and which should be listed in the reason selection?
- Q12. Credit note against an abbreviated tax invoice: allowed, and what buyer data is required?

## AI review record (issue #21) — AI review, not a licensed tax advisor sign-off

**This is an AI review requested by the product owner in place of a human expert. It is not a sign-off by a licensed Thai tax advisor or auditor and is not legal advice.** Reviewed 2026-12-16 against the statute text published on rd.go.th (read in full, verbatim Thai) and the code on `main` (`apps/api/packs/th-accounting.json` 1.11.0, `th-product.json`, `th-sales.json`, `th-purchasing.json`, tests under `apps/api/test`).

Sources read:

- Revenue Code ss.80-82/18: https://www.rd.go.th/5206.html (page updated 30-10-2023)
- Revenue Code ss.85-86/14: https://www.rd.go.th/5208.html (page updated 16-09-2025)

### Section-number corrections

| Where | Draft said | Correct reading (verbatim source) |
|---|---|---|
| TC-12 | "credit note is treated as a tax invoice for numbering and record rules (s.86/4 paragraph 2)" | s.86/10 last paragraph applies **s.86/4 paragraph 2**, which is the rule that items are in **Thai language and Thai baht** (foreign language/currency only with Director-General approval), and deems the credit note a tax invoice. Sequential numbering comes from **s.86/4(4)** (and s.86/10(5) for the original invoice number), not from paragraph 2. |
| VAT rate | "VAT 7%" (no section) | s.80 sets **10%**; the rate is reduced to 7% by Royal Decree under s.80 paragraph 2 (latest decree linked on the page: No. 724 B.E. 2564; the reduction is renewed periodically, so the 7% value must stay data, not code). |
| Debit note | "s.82/9" only | Debit note **content** is s.86/9; s.82/9 is the tax effect (output VAT in the month the debit note is issued). |
| Tax invoice per branch | not cited | s.86 paragraph 3: tax invoices are issued **per place of business (branch)** unless the Director-General decides otherwise. |
| Net VAT | not cited | s.82/3: output tax minus input tax per tax month. |

### Item results

| ID | Item | Result | Evidence |
|---|---|---|---|
| R-1 | VAT rate 7% | **Pass** | s.80 + Royal Decree (5206.html). Rate is data: `x_tax` seeds `VAT 7% (Sales)` / 0% export / exempt in `th-product.json`; `x_move.x_vat_rate` default 7 in `th-accounting.json`. |
| R-2 | Tax invoice continuous numbering (s.86/4(4)) | **Pass** | `ir.sequence` INV/CN/DN/BILL/VCN/JE all `implementation: no_gap`, `perCompany` (`th-accounting.json`); `th-inventory-numbering.test.ts`, `credit-note-limit-19.test.ts`. |
| R-3 | Numbering per branch (s.86 para 3) | **Done (#162, 1.12.0)** | `x_branch` (place of business, 5-digit code, 00000 = head office on `res.company.x_branch_code`); a new branch gets its own `INV/<code>/`, `CN/<code>/`, `DN/<code>/` no-gap sequences; `x_move.x_branch_id` selects them at posting. `th-tax-compliance-162.test.ts`. |
| R-4 | Seller and buyer 13-digit tax ID and head office / branch code (s.86/4(2),(3); buyer tax ID/branch for VAT-registered buyers is from DG announcements, not re-read here) | **Done (#162)**: pack automation `th_accounting.partner_tax_id_check` refuses a Thai tax ID that is not 13 digits with a valid mod-11 check digit (`[TAXID-INVALID]`; Thai = country TH, or no country and a numeric value) and a branch code that is not 5 digits (`res.partner.x_branch_code`). Was: | `res.partner.vat` is free char (`packages/engine/src/base/partner.ts`), no 13-digit/checksum check, no branch field. Locked after a posted document (`field_lock_partner_vat`, `partner-vat-lock-108.test.ts`) = Pass for immutability. |
| R-5 | Required tax invoice fields printed (s.86/4(1)-(8), word "ใบกำกับภาษี") | **Done (#162)**: reports `ใบกำกับภาษี / Tax Invoice`, `ใบลดหนี้ / Credit Note`, `ใบเพิ่มหนี้ / Debit Note` (`ir.actions.report`, PDF through `report-pdf.service`). Drafts print a DRAFT banner. Was: | No tax invoice / ใบลดหนี้ / ใบเพิ่มหนี้ print layout in the packs. |
| R-6 | Thai language, THB amounts (s.86/4 para 2) | **Done (#162)**: Thai headings; stored `x_amount_untaxed_thb` / `x_amount_vat_thb` / `x_amount_total_thb` from the posted company-currency lines (rate of the invoice date); foreign amounts are shown as reference. Q7 (which rate for a note) stays open. Was: | Foreign-currency invoices exist (`x_currency_id`); THB VAT conversion is open as Q7. |
| TC-1 | CN VAT reduces output tax in month issued (s.82/10) | **Pass** | Verbatim text confirmed. CN VAT is posted on the CN date. |
| TC-2 | CN reasons (s.82/10(1)-(4)) | **Pass** | Verbatim list matches; selection `x_cn_reason` = price_goods / price_service / goods_return / service_cancel / other_dg + `x_cn_reason_text` (required before posting). Announcement No. 82 is linked at https://www.rd.go.th/3380.html; its content is not encoded (other_dg is free text). |
| TC-3 | CN content (s.86/10(1)-(7)) | **Partial** | Data held (origin invoice, values, reason); print layout missing (R-5). "Total CNs ≤ invoice" is not express text — confirmed as a product control (TC-10). |
| TC-4 | Issue in event month or next month (s.86/10 para 1) | **Done (#162), warning only**: `x_issue_window_warning` (`[NOTE-LATE]`) on draft credit/debit notes dated after the month following `x_event_date` (or the original invoice date). Was: | Verbatim confirmed; no warning exists (known limit 2). |
| TC-5 | Extra fields from DG announcements | **Follow-up #162** | Part of R-4/R-5. |
| TC-6..TC-9 | RD rulings | **N-A (not statute)** | Rulings are not re-verified here; they do not change any implemented rule. |
| TC-10 | Total CNs ≤ invoice | **Pass (as control)** | Not an express statutory limit; s.86/10(5) frames the CN as a difference against the original value, so the limit is a sound control. `[CN-LIMIT-*]`, `credit-note-limit-19.test.ts`. |
| TC-11 | No payment-state condition | **Pass** | s.82/10 has no payment condition (verbatim). |
| TC-12 | CN is deemed a tax invoice | **Pass, with section fix** | See corrections table. Posted CN cannot be cancelled/deleted (lifecycle). |
| DN-1 | Debit note (s.86/9, s.82/9): original invoice, reason, increase-only | **Done (#162)**: posting needs `x_dn_origin_id` = posted customer invoice of the same customer/company (`[DN-NO-ORIGIN]`), an s.82/9 reason (`[DN-NO-REASON]`), and a date not before the invoice (`[DN-DATE]`). Was: | `out_debit` type and `DN/` no-gap sequence exist, but no rule requires an original invoice or a reason on a debit note (the origin/reason rules cover `out_refund` only). |
| WHT | Withholding tax | **N-A** | Out of v1 scope. |

Open questions Q1-Q12 above: Q1 answered (no express limit; product limit kept as control); Q9 kept (dating a note before its invoice is refused; no statute allows it). The rest stay open for a licensed advisor before production use.
