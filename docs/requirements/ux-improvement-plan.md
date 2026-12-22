# UX Improvement Plan — SAMUD Web (all tenants)

Scope: platform-wide (every tenant, every pack), not a single workspace.
Sources: UX review on the `dev` workspace (2026-12-19) + Sidebar IA / Sprint proposal.

## Principles
1. Show the user's own work first (role-based landing).
2. No unexplained empty screens.
3. Human labels, never technical ids (`studio.action_x_…`, `Company #1`, `x_state`).
4. Buttons say what happens (colour by meaning, confirm irreversible actions).
5. Errors in one language (the user's) with steps to fix.

## Key finding that changes Sprint 2 task 2
The accounting items currently seen under **Settings** (Chart of Accounts, Journals, Journal Items, Full Reconciliation, Fiscal Years …)
are auto-generated Studio model actions (`studio.action_x_account`, `studio.action_x_move_line`, …), **not** pack menus.
`th_accounting` already ships a proper top-level **Accounting** menu (Invoices, Payments, Bank Statements, Reconciliation,
Chart of Accounts, Journals, Fiscal Years, Lock Dates, Reporting …), but it is gated to `th_accounting.user/manager`;
the admin is only in `base.group_system`, so it is hidden.
→ Do **not** edit `th-accounting.json` menus. Fix = (a) installers/admins see pack menus (Sprint 0),
(b) Studio auto-menus move behind **Dev Mode** (Sprint 2).

## Target sidebar (Information Architecture)

### Workspace (daily work)
- Home (role-based landing)
- Pack top-level menus, each shown only when installed + user has rights: Sales & CRM, Inventory & Purchasing,
  **Accounting** (from `th_accounting`), Wholesale Delivery, …
- Settings (core only): Users, Groups, Companies
  - Technical (sequences, crons, automations, access rights, Studio model actions …) — **Dev Mode only**

### Admin Console (collapsible groups, open/closed state remembered)
- A. Studio Builder: Studio Home, Models & Fields, Views & Buttons, Report Designer, Automation, Studio Copilot
- B. Users & Access: Roles & Permissions, Users & Invitations
- C. Organization & System: Company & Packs, Pack Marketplace, Integrations, Plan & Billing, Tenant Control Plane

### Sidebar footer
- Workspace badge (fixed in #185), TH/EN, theme toggle
- **Dev Mode** switch (per user, remembered): hides `Action XML ID` columns and Settings › Technical when off

## Sprints (1 week each)

| Sprint | Goal | Tasks | Main files | Acceptance criteria |
|---|---|---|---|---|
| **0 — Foundations** (blocker) | Installed packs are usable right away | 1. Admin / pack installer can see pack menus (system group gets each pack's manager group, or installer added on apply)<br>2. Find root cause of list "No data" while records exist (suspect company filter), fix; smart empty state (reason + "create first record" / "switch company")<br>3. Page title = menu/action name, fallback model label — never `studio.action_…`<br>4. Company switcher shows company name | `apps/api/src/engine/packs.service.ts`, `apps/web/app/pages/app/[actionXmlId]/*`, `apps/web/app/layouts/app.vue` | Admin applies a pack → its menu appears without extra steps; list with data never shows "No data"; no technical ids in titles |
| **1 — Visual hierarchy & quick wins** | Less clutter, clear focus | 1. The 3 top cards use one style (secondary/outline); "Open Models" no longer dominates<br>2. Quick Launch "Open →" → ghost/arrow icon; whole row clickable<br>3. Hide `Action XML ID` column by default (tooltip / Dev Mode) | `apps/web/app/pages/app/index.vue`, `apps/web/app/layouts/app.vue` | Table buttons don't compete with cards; row click opens the menu; screen clean with Dev Mode off |
| **2 — Sidebar IA & navigation** | Menus easy to find | 1. Admin Console 13 items → 3 collapsible groups (state remembered)<br>2. Studio auto-generated model actions move under Settings › Technical (Dev Mode); accounting users use the `th_accounting` Accounting menu<br>3. Dev Mode switch in footer | `apps/web/app/layouts/app.vue`, `apps/web/app/composables/useAuthStore.ts` (user pref) | Admin groups clear; accountant reaches Chart of Accounts without Settings; Technical hidden unless Dev Mode |
| **3 — Quick Launch & 100% Thai** | Shortcuts useful, language complete | 1. Local search + tabs (All / Pinned / Settings / Accounting) on Quick Launch<br>2. ★ Pin/favourite (user preference, fallback localStorage), pinned on top<br>3. Translate Quick Launch, Settings, cards, **menu names** (pack menu `name_th` or translation table) | `apps/web/app/pages/app/index.vue`, `apps/web/app/locales/th.ts`, `apps/web/app/locales/en.ts`, pack menu labels | Find & pin any of ~63 entries in < 2 s; no English in main menus when TH selected |
| **4 — Platform UI building blocks** | Every pack looks professional | 1. `ir.transition` `kind: primary/warning/danger` + `confirm` → coloured buttons + confirm dialog<br>2. `raise()` bilingual message, shown in user language<br>3. Menu counters ("Ready to bill (5)") from a domain<br>4. Form header banners with action (credit over limit, stock short, overdue) | engine `policy/transition.ts`, `expr`, web form/list components | Wholesale buttons coloured with confirm; errors single-language; counters visible |
| **5 — Work views** | Each role sees its queue | 1. Auto Kanban for models with a lifecycle (columns = states)<br>2. Role-based landing (`home_action` per group; default "My Work" across packs) | engine metadata + web views | Prep team lands on today's queue; prep orders shown as Kanban |
| **6 — Polish** | Fewer questions from new customers | 1. Marketplace: 2-line names, "requires" list, "install with dependencies", Demo badge<br>2. Mobile/tablet: collapsible sidebar ☰, 44 px targets, single-column forms<br>3. Default language from workspace/company setting<br>4. Post-install onboarding checklist | `apps/web/app/pages/studio/marketplace.vue`, layouts, settings | Non-technical admin installs a pack and finishes setup unaided |

## Already done
- #185: POS/Storefront links only when pack installed + user has rights; workspace badge shows the session tenant.

## After Sprint 4–5 (pack follow-up)
`th_wholesale_delivery`: button kinds, role home pages, menu counters, credit banner, tablet prep screen.
