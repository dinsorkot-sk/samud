# 00. Layouts, App Shell, Middlewares & Permissions

## 1. Layout Shells (4 Layouts)

### 1.0 `public` Layout (`layouts/default.vue` — SaaS Marketing)
Used on root domain for `/` (Landing), `/pricing`, `/docs/**`, `/changelog` (inspired by `nuxt-ui-templates/saas`).

```text
+------------------------------------------------------------------+
| [SAMUD ERP]   Features   Pricing   Docs     [Sign in] [Sign up]  |
|------------------------------------------------------------------|
|                                                                  |
|                          <slot />                                |
|              (Landing / Pricing / Nuxt Content Docs)             |
|                                                                  |
|------------------------------------------------------------------|
| (c) SAMUD ERP  |  Product  |  Resources  |  Legal  | [DarkMode]  |
+------------------------------------------------------------------+
```
- **Nuxt UI:** `UHeader`, `UNavigationMenu`, `UMain`, `UFooter`, `UFooterColumns`, `UColorModeButton`, `UButton`.

### 1.1 `auth` Layout (`layouts/auth.vue` — per `nuxt-ui-templates/saas`)
Used for `/signup`, `/login`, `/login/verify`, `/mfa/enroll`, `/invitations/accept`.

```text
+------------------------------------------------------------------+
| [<-- Back to Home] (UButton subtle/ghost)                        |
|                                                                  |
|               +----------------------------------+               |
|               |           UPageCard              |               |
|               |                                  |               |
|               |            <slot />              |               |
|               |      (UAuthForm / MFA / Invite)  |               |
|               |                                  |               |
|               +----------------------------------+               |
|                                                                  |
+------------------------------------------------------------------+
```
- **Nuxt UI:** Full-height centered flex container (`h-screen flex items-center justify-center px-4`), `UButton` (`icon="i-lucide-chevron-left"`, `to="/"`, `variant="subtle"`), and `UPageCard` (`max-w-sm w-full`) wrapping `<slot />`. Child pages render `UAuthForm` inside the card.

### 1.2 `app` Layout (`layouts/app.vue`)
Used for all authenticated tenant workspace (`/app/**`), Studio (`/studio/**`), and Admin (`/admin/**`) pages.

```text
+----------------------+-------------------------------------------+
| SAMUD ERP [PlanBadge] | [Toggle] Breadcrumb  [Company v] [User v] |
|----------------------|-------------------------------------------|
| ADMIN CONSOLE        |                                           |
| (if admin group)     |                                           |
| > Studio Home        |                                           |
|   Models & Fields    |                                           |
|   Views & Buttons    |              <slot />                     |
|   Roles & Access     |         (UDashboardPanel body)            |
|   Users & Invites    |                                           |
|   Company & Packs    |                                           |
|   Plan & Billing     |                                           |
|----------------------|                                           |
| WORKSPACE (dynamic)  |                                           |
| > [GET /api/ui/menus]|                                           |
|   ...                |                                           |
|----------------------|                                           |
| [User]  [Security]   |                                           |
+----------------------+-------------------------------------------+
```
- **Nuxt UI:** `UDashboardGroup`, `UDashboardSidebar`, `UDashboardSidebarToggle`, `UDashboardSidebarCollapse`, `UNavigationMenu` (Admin Console + Dynamic `GET /api/ui/menus`), `UDashboardPanel`, `UDashboardNavbar`, `USelectMenu` (Company switcher), `UDropdownMenu` (Security Settings, Sign out), `UBadge` (Tenant Plan), `UToast` (SSE `GET /api/bus`).

### 1.3 `portal` Layout (`layouts/portal.vue`)
Used for `/portal` (token-scoped external document viewer, no internal sidebar).

```text
+------------------------------------------------------------------+
| SAMUD PORTAL                            [Print / Download PDF]   |
|------------------------------------------------------------------|
|                                                                  |
|                          <slot />                                |
|                   (Read-only Document View)                      |
|                                                                  |
+------------------------------------------------------------------+
```
- **Nuxt UI:** Top bar + `UContainer` + `UButton`.

---

## 2. Route Middlewares

| Middleware | Applied to | Behavior |
|---|---|---|
| `auth` | `/app/**`, `/studio/**`, `/admin/**`, `/settings/**` | Checks Bearer token; loads `GET /api/auth/me` & `GET /api/ui/menus`; redirects to `/login?redirect=...` on missing/401; handles `403 Tenant Suspended` screen |
| `guest` | `/login`, `/signup`, `/invitations/accept` | Redirects authenticated users to `/app` |
| `admin` | `/studio/**`, `/admin/**` | Checks `groupCodes` (`base.group_system` / `base.group_erp_manager`); aborts with 403 Permission Denied if unauthorized |
| `company-context` | Workspace & Studio pages | Ensures valid `activeCompanyId` from `auth.me.companies` and injects `context: { companyIds }` into model `POST` requests |

---

## 3. Permission Model (UI vs Backend)

- **Menu Level:** Sidebar renders only menus returned by `GET /api/ui/menus` + hides Admin Console for non-admins.
- **Model Level:** Hide `+ New Record` / `Import` / `Delete` when user lacks corresponding model ACL.
- **Field Level:** Hide fields with `groups` user lacks; render fields with `writeGroups` user lacks as `readonly`/`disabled`.
- **Button Level:** Query `POST /api/ui/buttons/:model` with current `ids` so backend evaluates guards; disable/hide unavailable buttons.
- **Error Fallback:** `401` → clear session & redirect `/login`; `403` → `UAlert` Permission Denied (or Suspended Tenant notice); `422` → `UAlert` Validation/Expression error while preserving unsaved form inputs.

---

## 4. Global Error Page (`app/error.vue`)

Handles `abortNavigation({ statusCode: 403 })` from `admin` middleware, `404 Not Found`, and unexpected `500` errors:
- **Nuxt UI:** `UError` (or `UPageCard` + `UAlert` + `UButton` calling `clearError({ redirect: '/app' })` or `'/'`).
- **403 (Admin / Suspended):** Clear message explaining why access is denied and a single safe next action (`Back to Workspace` or `Sign out`).
