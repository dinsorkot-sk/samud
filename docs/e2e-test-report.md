# SAMUD ERP — Playwright E2E Test Report

## 1. Executive Summary

| Metric | Value |
| --- | --- |
| **Execution Date** | 2026-12-18 (UTC `00:29:49Z` / Local `07:29:49 +07:00`) |
| **Total Test Cases** | **35** (across 6 spec files) |
| **Passed** | **35** |
| **Failed** | **0** |
| **Skipped** | **0** |
| **Flaky** | **0** |
| **Pass Rate** | **100.0%** (35 / 35) |
| **Total Duration** | **4m 51s** (`291.4s`, `--workers=1`) |
| **TypeScript Check (`apps/web/e2e/`)** | **PASS** (0 errors) |
| **Engine Concept Gate (`pnpm check:concept`)** | **PASS** (`no business logic found in packages/engine`) |
| **Environment** | Windows 11 · Node `v26.14.0` · pnpm `10.15.1` · Playwright `1.65.2` (Chromium) · NestJS API (`127.0.0.1:3001`, PGlite, `SAMUD_MODULES=base`) · Nuxt Built Web (`127.0.0.1:3010`) |

### Summary by Spec File

| Spec File | Total | Passed | Failed | Skipped | Mode | Notes |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| `apps/web/e2e/smoke.spec.ts` | 2 | 2 | 0 | 0 | Real API | 100% pass |
| `apps/web/e2e/staff-flow.spec.ts` | 6 | 6 | 0 | 0 | Mocked API (TH) | 100% pass |
| `apps/web/e2e/studio-builder.spec.ts` | 4 | 4 | 0 | 0 | Real API | 100% pass (**UX-01** resolved) |
| `apps/web/e2e/public-auth-portal.spec.ts` | 9 | 9 | 0 | 0 | Real API + Portal mock | 100% pass (**BUG-01** resolved) |
| `apps/web/e2e/admin-rbac-platform.spec.ts` | 7 | 7 | 0 | 0 | Real API + 1 mocked super-admin | 100% pass (**BUG-02** resolved) |
| `apps/web/e2e/workspace-erp-flows.spec.ts` | 7 | 7 | 0 | 0 | Real API | 100% pass (**BUG-03** & **BUG-04** resolved) |
| **Total** | **35** | **35** | **0** | **0** | — | **100.0% pass** |

---

## 2. How to Run

### Windows PowerShell 5.1 (Local Verification)

> **Important:** On Windows PowerShell 5.1, quote `'--reporter=list,html,json'` so commas are not split into an array, and use `--workers=1` so PGlite WASM tenant provisioning does not starve the single-process NestJS event loop.

```powershell
# 1. Build (if sources changed)
pnpm build

# 2. Typecheck E2E specs
pnpm --filter @samud/web exec tsc --noEmit --target ES2022 --module ESNext --moduleResolution bundler --strict --skipLibCheck --types node `
  e2e/helpers/samud.ts e2e/smoke.spec.ts e2e/staff-flow.spec.ts `
  e2e/public-auth-portal.spec.ts e2e/studio-builder.spec.ts `
  e2e/admin-rbac-platform.spec.ts e2e/workspace-erp-flows.spec.ts

# 3. Start API (if 3001 is not already live) + Built Web on 3010, run Playwright, and stop owned PIDs
$apiProc = $null; $webProc = $null; $exitCode = 1
try {
  $apiUp = $false
  try { $apiUp = (Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:3001/health' -TimeoutSec 2).StatusCode -eq 200 } catch {}
  if (-not $apiUp) {
    $apiProc = Start-Process -FilePath 'node' -ArgumentList 'dist/main.js' -WorkingDirectory (Resolve-Path 'apps/api') -PassThru -NoNewWindow
    for ($i = 0; $i -lt 60; $i++) {
      try { if ((Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:3001/health' -TimeoutSec 2).StatusCode -eq 200) { $apiUp = $true; break } } catch {}
      Start-Sleep -Seconds 1
    }
    if (-not $apiUp) { throw 'API health check failed' }
  }

  $env:HOST = '127.0.0.1'; $env:PORT = '3010'
  $webProc = Start-Process -FilePath 'node' -ArgumentList '.output/server/index.mjs' -WorkingDirectory (Resolve-Path 'apps/web') -PassThru -NoNewWindow
  $webUp = $false
  for ($i = 0; $i -lt 60; $i++) {
    try { if ((Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:3010/login' -TimeoutSec 2).StatusCode -eq 200) { $webUp = $true; break } } catch {}
    Start-Sleep -Seconds 1
  }
  if (-not $webUp) { throw 'Web health check failed' }

  $env:PLAYWRIGHT_BASE_URL = 'http://127.0.0.1:3010'
  $env:PLAYWRIGHT_HTML_OPEN = 'never'
  $env:PLAYWRIGHT_JSON_OUTPUT_NAME = 'test-results/results.json'
  pnpm --filter @samud/web exec playwright test --workers=1 '--reporter=list,html,json'
  $exitCode = $LASTEXITCODE
} finally {
  if ($webProc -and -not $webProc.HasExited) { Stop-Process -Id $webProc.Id -Force -ErrorAction SilentlyContinue }
  if ($apiProc -and -not $apiProc.HasExited) { Stop-Process -Id $apiProc.Id -Force -ErrorAction SilentlyContinue }
}
exit $exitCode
```

### CI Command (`.github/workflows/ci.yml` — `e2e` job)

```bash
pnpm build
cp apps/api/.env.example apps/api/.env
node apps/api/dist/main.js &
HOST=127.0.0.1 PORT=3000 node apps/web/.output/server/index.mjs &
PLAYWRIGHT_BASE_URL=http://127.0.0.1:3000 pnpm --filter @samud/web test:e2e
```

---

## 3. Coverage Matrix by Module / Feature Area

| Module / Feature Area | Spec File(s) | Coverage Scope | Status |
| --- | --- | --- | --- |
| **1. Public & Marketing Pages** | `smoke.spec.ts`, `public-auth-portal.spec.ts` | `/`, `/pricing` (Starter/Pro/Enterprise), `/docs` (category filter + search + reset), `/docs/build-module`, `/updates` | **PASS** (2/2) |
| **2. Auth, Security, MFA & Invitations** | `public-auth-portal.spec.ts` | `/signup` validation & 409 duplicate, `/login` validation & `?redirect=`, `auth`/`guest` middleware, logout, `/settings/security` (API keys create/revoke + password change), `/invitations/accept`, `/mfa/enroll`, `/login/verify`, `/login/recover` | **PASS** (5/5) |
| **3. Customer Portal** | `public-auth-portal.spec.ts` | `/portal` missing token warning, invalid token 401 error state, valid token document view (title, status badge, formatted fields, financial summary, messages) | **PASS** (2/2) |
| **4. No-Code Studio** | `smoke.spec.ts`, `studio-builder.spec.ts` | `/studio/models` (validation, live & draft creation), `/studio/models/[model]` (typed fields, `rec_name`, mixin attach, revisions modal & discard), `/studio/views` (View Designer, Server Actions, Buttons, Menus & Window Actions), `/studio/copilot` (plan preview & apply), `/studio/marketplace` (all 6 packs, JSON export, apply) | **PASS** (5/5) |
| **5. Admin Console & RBAC** | `admin-rbac-platform.spec.ts` | `/admin/company` (apply starter pack via modal, company VAT/lock update), `/admin/users` (list, edit groups, password reset, active toggle, invite validation), `/admin/roles` (create custom group, add model row, CRUD + scope, elevated confirmation modal), `/admin/billing` (plan badge, meters, invalid license key inline error), Real non-admin 403 route blocking & nav hiding | **PASS** (5/5) |
| **6. Platform Control Plane** | `admin-rbac-platform.spec.ts` | `/platform/tenants` non-default tenant 403 banner; mocked super-admin tenant table, plan change select, suspend/activate modal | **PASS** (2/2) |
| **7. App Shell & Dynamic Workspace** | `smoke.spec.ts`, `workspace-erp-flows.spec.ts` | `/app` Studio Home & Quick Launch refresh, Command Palette (`Ctrl+K`), Locale (`EN` ↔ `TH`) & Company switcher, Form View validation/CRUD, Search, Saved Filters, View modes (List/Kanban/Pivot/Graph), Archive/Unarchive + Show Archived, Side panels (Chatter, Activities, Attachments), CSV Export & Import | **PASS** (6/6) |
| **8. Thai Sales-to-Ledger & Bank Reconciliation** | `staff-flow.spec.ts`, `workspace-erp-flows.spec.ts` | Mocked Thai UI full flow (SO → Invoice → Post `x_move` → Payment → Reconciliation), role visibility (`th_sales.user`), 403 screens, empty/500 retry, Bank CSV import & reconcile; Real-API end-to-end Customer → Product → SO (O2M) → Confirm → Invoice → Post (auto `x_move`) → Payment → Reconcile → Unreconcile | **PASS** (7/7) |

---

## 4. Detailed Test Case Results

### 4.1 `apps/web/e2e/smoke.spec.ts` (2/2 Passed)

| # | Test Case | Status | Duration | API Mode |
| --- | --- | --- | ---: | --- |
| 1 | Public SaaS Funnel › navigates Landing (/) -> Pricing (/pricing) -> Signup (/signup) | **PASS** | 20.0s | Real API |
| 2 | Authenticated Studio & Dynamic Workspace › visits Studio (/studio/models, /studio/views) and Dynamic Workspace (/app/[actionXmlId] List/Kanban/Pivot/Graph/Form) | **PASS** | 12.4s | Real API |

### 4.2 `apps/web/e2e/staff-flow.spec.ts` (6/6 Passed)

| # | Test Case | Status | Duration | API Mode |
| --- | --- | --- | ---: | --- |
| 3 | runs full flow: sale confirmation -> invoice -> posting -> payment -> reconciliation | **PASS** | 8.2s | Mocked (TH) |
| 4 | enforces role visibility: sales own/team scope, payment-status-only, and permission-denied | **PASS** | 1.9s | Mocked (TH) |
| 5 | shows permission-denied on reconciliation and payments for sales user | **PASS** | 1.5s | Mocked (TH) |
| 6 | shows permission-denied on accounting payments for sales user | **PASS** | 1.6s | Mocked (TH) |
| 7 | shows empty and error states on staff list screen | **PASS** | 2.1s | Mocked (TH) |
| 8 | imports bank statement CSV with journal selector and reconciles GL move line | **PASS** | 2.1s | Mocked (TH) |

### 4.3 `apps/web/e2e/public-auth-portal.spec.ts` (9/9 Passed)

| # | Test Case | Status | Duration | API Mode |
| --- | --- | --- | ---: | --- |
| 9 | Public Pages › renders Landing (/), Pricing (/pricing), Docs (/docs, /docs/build-module), and Updates (/updates) | **PASS** | 5.3s | Real Web |
| 10 | Authentication Lifecycle & Middleware › validates /signup (invalid slug, short password, duplicate slug 409) | **PASS** | 9.8s | Real API |
| 11 | Authentication Lifecycle & Middleware › enforces auth & guest middleware, validates /login, preserves ?redirect=, and logs out cleanly | **PASS** | 12.7s | Real API |
| 12 | Security Settings (/settings/security) › creates and revokes an API key, validates password mismatch, and changes password | **PASS** | 11.6s | Real API |
| 13 | Invitations & MFA UI › handles /invitations/accept missing token, validation, and invalid token error | **PASS** | 2.1s | Real API |
| 14 | Invitations & MFA UI › renders /mfa/enroll (unauthenticated, invalid password error, valid start) | **PASS** | 10.1s | Real API + Mocked enroll 200 |
| 15 | Invitations & MFA UI › renders /login/verify and /login/recover missing-session and validation states | **PASS** | 3.5s | Real Web (**BUG-01** fixed) |
| 16 | Customer Portal (/portal) › shows missing token warning and invalid token error state | **PASS** | 2.0s | Mocked `/api/portal/read` 401 |
| 17 | Customer Portal (/portal) › renders shared document title, status badge, formatted fields, financial summary, and messages for valid token | **PASS** | 20.2s | Mocked `/api/portal/read` 200 |

### 4.4 `apps/web/e2e/studio-builder.spec.ts` (4/4 Passed)

| # | Test Case | Status | Duration | API Mode |
| --- | --- | --- | ---: | --- |
| 18 | Studio Models & Model Designer: validation, live & draft creation, typed fields, rec_name, mixin, and revisions | **PASS** | 23.4s | Real API |
| 19 | Studio Views, Buttons, Server Actions & Menus: design views, create action+button, and wire sidebar menu | **PASS** | 6.0s | Real API (**UX-01** fixed) |
| 20 | Studio Copilot: generate plan from example prompt, inspect preview, apply, and verify created model | **PASS** | 4.5s | Real API |
| 21 | Studio Pack Marketplace: list all 6 built-in packs, verify JSON export preview, and apply a pack from UI | **PASS** | 6.4s | Real API |

### 4.5 `apps/web/e2e/admin-rbac-platform.spec.ts` (7/7 Passed)

| # | Test Case | Status | Duration | API Mode |
| --- | --- | --- | ---: | --- |
| 22 | /admin/company: apply starter pack via confirmation modal and update company name & VAT/lock fields | **PASS** | 7.6s | Real API |
| 23 | /admin/users: list users, edit user (groups, password reset, active toggle) & invite modal validation | **PASS** | 3.5s | Real API |
| 24 | /admin/roles: list groups, create custom group e2e.reviewer, add model row with CRUD & scope, and confirm elevated save | **PASS** | 3.7s | Real API |
| 25 | /platform/tenants: non-default tenant admin sees 403 unauthorized warning banner | **PASS** | 0.7s | Real API |
| 26 | /platform/tenants (mocked super-admin): tenant table, plan change select, and suspend/activate modal | **PASS** | 2.7s | Mocked super-admin |
| 27 | Real RBAC negative checks: non-admin user (base.group_user) is blocked (403) from Studio/Admin/Platform routes and Admin nav is hidden | **PASS** | 2.3s | Real API |
| 28 | /admin/billing: plan badge, active status, usage meters, and invalid license key error | **PASS** | 1.0s | Real API (**BUG-02** fixed) |

### 4.6 `apps/web/e2e/workspace-erp-flows.spec.ts` (7/7 Passed)

| # | Test Case | Status | Duration | API Mode |
| --- | --- | --- | ---: | --- |
| 29 | 1. App Shell & UX › renders /app Studio Home, refreshes Quick Launch, navigates via Command Palette, switches locale & company | **PASS** | 10.9s | Real API |
| 30 | 2. Generic Dynamic Workspace › validates required fields, creates, views, and edits a record via Form View | **PASS** | 3.0s | Real API |
| 31 | 2. Generic Dynamic Workspace › supports search, saved filters (save, apply, delete), and view mode switching (List, Kanban, Pivot, Graph) | **PASS** | 4.6s | Real API |
| 32 | 2. Generic Dynamic Workspace › archives and unarchives a record and toggles Show archived on the list | **PASS** | 4.7s | Real API |
| 33 | 2. Generic Dynamic Workspace › operates record side panels: Chatter message, Activity schedule/done, and Attachment upload/delete | **PASS** | 3.5s | Real API |
| 34 | 2. Generic Dynamic Workspace › exports CSV and imports CSV via dry-run preview and commit | **PASS** | 2.8s | Real API (**BUG-03** fixed) |
| 35 | 3. Real-API Thai Sales-to-Ledger & Reconciliation E2E › executes Customer -> Product -> SO (O2M) -> Confirm -> Invoice -> Post (auto x_move) -> Payment -> Reconcile -> Unreconcile | **PASS** | 39.6s | Real API (**BUG-04** fixed) |

---

## 5. Resolved Defects (BUG-01..04 & UX-01)

All 4 product bugs and 1 UX issue identified in the initial E2E verification run have been fixed and verified with a clean **35/35 (100%)** Playwright run:

| ID | Severity | Resolution | Verification |
| --- | --- | --- | --- |
| **BUG-01** | High | Moved `apps/web/app/pages/login.vue` → `apps/web/app/pages/login/index.vue` so `/login/verify` and `/login/recover` are no longer shadowed by a parent route without `<NuxtPage />`. | `public-auth-portal.spec.ts` (#15) **PASS** |
| **BUG-02** | Medium | Updated `apps/web/app/pages/admin/billing.vue` to pass `{ skipAuthRedirect: true }` on `POST /platform/license/activate` so invalid license key `401` errors render inline instead of logging out the admin. | `admin-rbac-platform.spec.ts` (#28) **PASS** |
| **BUG-03** | High | Updated `apps/api/src/engine/data-transfer.controller.ts` to accept optional `transferContext` (`lang`, `tz`, `activeTest`, `companyIds`) on `exportRequest`, `importOptions`, and `templateCreate`, forwarding `companyIds` and request context to `env()`. Added unit test coverage in `apps/api/test/data-transfer.test.ts` (18/18 passed). | `workspace-erp-flows.spec.ts` (#34) **PASS** |
| **BUG-04** | High | Updated `apps/web/app/components/record/One2ManyTable.vue` to merge `readonly` and `relatedOrComputed` flags from `fields_get` + view metadata and filter `create`/`update` O2M payloads through `isFieldWritable` / `writableLineValues` (stripping readonly, computed, archive, and engine-managed fields generically). | `workspace-erp-flows.spec.ts` (#35) **PASS** |
| **UX-01** | Low | Updated `apps/web/app/pages/studio/views.vue` to bind `v-model="activeTab"` initialized to `'views'` on `<UTabs>` so the first tab is active on initial load. | `studio-builder.spec.ts` (#19) **PASS** |

---

## 6. Test-Side Adjustments Applied During Verification

- **`public-auth-portal.spec.ts`**: Scoped `/login/verify` validation assertion to `[data-slot="error"]` (avoiding strict-mode collision with the subtitle paragraph containing identical helper copy) and cleared `sessionStorage.removeItem('samud_mfa_challenge')` between `/login/verify?challengeToken=...` and `/login/recover` missing-session verification.
- **`workspace-erp-flows.spec.ts`**:
  - Added `{ exact: true }` to the attachment upload visibility check (`e2e-spec-doc.txt`) so it does not collide with the transient upload toast (`Uploaded e2e-spec-doc.txt`).
  - In Test #35 (Thai Sales-to-Ledger & Reconciliation E2E, running end-to-end past SO creation for the first time after **BUG-04**):
    - Replaced `expect(postedSaleInv.x_state).toBe('posted')` with `expect.poll(...)` after `Post Invoice` and added `expect.poll(...)` after `Post Payment` so the test waits for the async server transition to complete instead of racing the dialog close.
    - Updated `x_payment` Many2One account lookups from account codes (`1110`/`1120`) to `x_account` `rec_name` values (`Cash and Bank` / `Accounts Receivable`), and selected required `Company`, `Currency` (`THB`), and `Company Currency` (`THB`) fields on the New Payments form.

---

## 7. Generated Report Artifacts

- **Playwright HTML Report:** `apps/web/playwright-report/index.html`
- **Playwright JSON Report:** `apps/web/test-results/results.json`
- **Markdown Test Report:** `docs/e2e-test-report.md`
