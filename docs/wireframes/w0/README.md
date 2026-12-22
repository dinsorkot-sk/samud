# W0: SAMUD ERP SaaS Wireframes & UI Architecture

Status: Design spec (pre-W1), split by domain/phase according to our agreed plan (`W1`–`W7` + `S1` SaaS Public & Tenant Onboarding), aligned with [nuxt-ui-templates/saas](https://github.com/nuxt-ui-templates/saas).
Target UI library: **Nuxt 4 + Nuxt UI (`@nuxt/ui` v4.12.0) + `@nuxt/content`** — use Nuxt UI components directly without custom wrapper layers.
Theme preset: https://ui.nuxt.com/theme?doc=ddTfbpswFAbwV0FHqrRKxDo--A_mcrvaxaRJfQIHvBSVmMqQrlHEu08Y2joku_X52XzOF7jAmwtD23uoeA513_VhgOoCr6E92nCGCup-b7sRchhc3fsmXdwdgj1DDq3_08-LZ-shh782-NYfoAJ73LsAOXh3GoPtNvumHIJt2tMAFTJOMoc_vR_nhw_WD1DBz--_st-de8-erB-yH71vnB9cM298tZ0bRxejrgHnfc-2WdYkQgX9S1c_fzOSFQ8ZMiTKSCHTVDxCDhwTgqyMRMiMZMm0ioQSUnKmIjE8I6mZ1momRUI0MTMTLuIhqMpZiEQowXQUpYqEZDxEJkTqJQpRGdMiyZmohAjDKJ5iMpKGaWNmoVOBq5AUiVqeUyakwDUKmhjFFGImJiGETMQrqyJeWVIUyU_L1_tgoTMShhkyjzBN-VXN_-3FMP6QYYY3bZRLekTKSGhWFmbbhhEfRC5Em20bhsfjGaKOxCDf1lGqNT7nCxFmW4dWS6fI5weVDLne1iHl-ufhKiMhWGmKmz7ogyyncE03fQgmF1JEQpxu-lAflzbLKWbbB62lIparoLmPKYdhPHduLmDsX5x_-uxjtzu1u893_QKNDS9QScQpX2bJS3-Brj08j1ApxPyOPNW1G4a7pywfiDuDz2_FnZkLoQ93J_tDkoan67vjaXRNMqWvrPoKus692RubAFvXzl-D4guM7n3cNe3xeAXUBmzTbOdj76_m-nqeTMqveyQp9n1oXEiY2M5uIsy7p2n6Bw

## Index

| File | Scope | Phase |
|---|---|---|
| [00-layouts-and-shell.md](./00-layouts-and-shell.md) | 4 Layouts (`public`, `auth`, `app`, `portal`), 4 Middlewares, Permission model, Dynamic Menu & Company Switcher | `W1`, `W3`, `S1` |
| [01-auth-and-onboarding.md](./01-auth-and-onboarding.md) | SaaS Public (`/` landing, `/pricing`, `/docs`), `/signup` (with plan), `/login`, `/login/verify`, `/mfa/enroll`, `/invitations/accept`, `/settings/security` | `S1`, `W2` |
| [02-workspace-dynamic.md](./02-workspace-dynamic.md) | `/app` (Studio Home), `/app/[actionXmlId]` (Generic List & Form, O2M inline, Workflow Buttons, Chatter, PDF, XLSX) | `W3`, `W4` |
| [03-studio-builder.md](./03-studio-builder.md) | `/studio/models`, `/studio/models/[model]`, Add Field, Revisions, `/studio/views` | `W5` |
| [04-admin-console.md](./04-admin-console.md) | `/admin/roles`, `/admin/users` (Invitations & Password Reset), `/admin/company` (Lock dates & Starter Packs), `/admin/billing` (Plan & Usage) | `W6`, `S1` |
| [05-reconciliation-and-portal.md](./05-reconciliation-and-portal.md) | `/app/reconciliation` (Payment ↔ Invoice), `/portal` (Token-scoped document viewer) | `W7` |
| [06-components-and-states.md](./06-components-and-states.md) | Nuxt UI SaaS + Dashboard component inventory, Responsive rules, Loading/Empty/403/422 states (`team/UX-STANDARD.md`) | All |

## Core Principles

1. **Dual-surface SaaS Architecture:** Public marketing & onboarding (`public` / `auth` layouts on root domain `samud.app`) separate cleanly from the tenant ERP workspace (`app` layout on `acme.samud.app` or `/app`).
2. **Metadata-driven Workspace:** Never hard-code business modules (Sales, Invoices, Payments) in `apps/web` or engine. Menus come from `GET /api/ui/menus`, views from `GET /api/ui/view/:model/:type`, buttons from `POST /api/ui/buttons/:model`.
3. **Backend-enforced Security:** ACLs (`ir.model.access`), Record Rules (`ir.rule`), Field `groups`/`writeGroups`, and Transition guards are enforced by `apps/api`. Frontend permissions only shape UX (hide/disable/readonly).
4. **SaaS Tenant Lifecycle (`S1`):** Resolve `tenant` from subdomain (`acme.samud.app` → `acme`) with fallback for `localhost`; support `/signup` (`POST /api/platform/signup`) with plan selection and `active`/`suspended` tenant status guard.
