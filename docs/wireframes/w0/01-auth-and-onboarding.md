# 01. SaaS Public Pages, Onboarding & Auth (`S1` + `W2`)

## 1. SaaS Public Pages (Layout: `public` / `default.vue`)

### 1.1 `/` — SaaS Landing Page (`pages/index.vue`)
*(Note: When accessed on a tenant subdomain like `acme.samud.app`, `/` redirects to `/app` or `/login`.)*
```text
+------------------------------------------------------------------+
|  No-Code ERP & Thai Accounting, Built for Growing Teams          |
|  [ Start Free Workspace -> ]   [ View Pricing ]                  |
|------------------------------------------------------------------|
|  [ Studio Builder ]   [ Thai VAT & WHT ]   [ Real-time Ledger ]  |
|------------------------------------------------------------------|
|  Ready to launch your workspace?             [ Create Account ]  |
+------------------------------------------------------------------+
```
- **Nuxt UI:** `UPageHero`, `UPageSection`, `UPageGrid`, `UPageCard` / `UPageFeature`, `UPageCTA`, `UButton`.

### 1.2 `/pricing` — Plans & Pricing (`pages/pricing.vue`)
```text
+------------------------------------------------------------------+
| Simple, Transparent Plans                ( ) Monthly  (*) Yearly |
|------------------------------------------------------------------|
| +----------------+  +------------------+  +--------------------+ |
| | Starter (Free) |  | Pro (Recommended)|  | Enterprise         | |
| | 0 THB / mo     |  | 1,990 THB / mo   |  | Custom             | |
| | • 1 Company    |  | • Multi-company  |  | • Dedicated DB     | |
| | • 3 Users      |  | • Thai VAT/WHT   |  | • Custom SLA       | |
| | [Start Free]   |  | [Start 14d Trial]|  | [Contact Sales]    | |
| +----------------+  +------------------+  +--------------------+ |
+------------------------------------------------------------------+
```
- **Nuxt UI:** `UPageHero`, `UPricingPlans`, `UPricingPlan`, `USwitch` / `UTabs` (billing cycle), `UAccordion` (FAQ).

### 1.3 `/docs/**` — Product Docs (`@nuxt/content`)
- **Nuxt UI:** `UContentSurround`, `UContentToc`, `UContentSearch`, `UPageAside`.

---

## 2. Onboarding & Auth Pages (Layout: `auth`)

### 2.1 `/signup` — SaaS Tenant Onboarding (`S1`)
```text
+----------------------------------+
| Create your SAMUD workspace      |
|----------------------------------|
| Workspace   [ acme             ] |
|             acme.samud.app       |
| Plan        [ Pro (14-day trial)v]
| Admin Name  [ Alice Admin      ] |
| Email       [ alice@acme.co    ] |
| Password    [ ••••••••••••     ] |
|                                  |
| [!] Workspace slug already taken |
|                                  |
| [      Create Workspace        ] |
| Already have one? Sign in        |
+----------------------------------+
```
- **Nuxt UI:** `UAuthForm` (inside `auth` layout's `UPageCard`), `:fields` (`tenant`, `plan`, `name`, `email`, `password`), `:schema` (Zod), `#validation` (`UAlert`), `#footer` (`ULink` to `/login`).
- **API:** `POST /api/platform/signup` → provisions tenant DB, inserts `platform_tenants` row (`status: 'active'`, `plan`), creates admin user, returns Bearer session → redirect `/app`.

### 2.2 `/login` — Sign In (`W2`)
```text
+----------------------------------+
| Sign in to SAMUD                 |
|----------------------------------|
| Workspace [ default            ] | (auto-filled & locked if subdomain present)
| Login     [ alice@acme.co      ] |
| Password  [ ••••••••••••       ] |
|                                  |
| [!] Invalid credentials (UAlert) |
|                                  |
| [          Sign in             ] |
| Need a workspace? Sign up        |
+----------------------------------+
```
- **Nuxt UI:** `UAuthForm` (inside `auth` layout's `UPageCard`), `:fields` (`tenant`, `login`, `password`), `:schema` (Zod), `#validation` (`UAlert`), `#description` (`ULink` to `/signup`).
- **API:** `POST /api/auth/login` → `200` (save token, redirect `/app`) or `202` (`challengeToken` → `/login/verify`).

### 2.3 `/login/verify`, `/login/recover` & `/mfa/enroll` — Two-Factor Auth (`W2`)
- **Pages:** `app/pages/login/verify.vue`, `app/pages/login/recover.vue`, `app/pages/mfa/enroll.vue`.
- **Nuxt UI:** `UAuthForm` / `UForm` (inside `auth` layout's `UPageCard`), `UPinInput` (6-digit TOTP on `verify`/`enroll`), `UInput` (43-char recovery code on `recover`), `UAlert`, `UButton`, `ULink` (`to="/login/recover"` / `to="/login/verify"`).
- **API:** `POST /api/auth/login/verify`, `POST /api/auth/login/recover`, `POST /api/auth/mfa/enroll`, `POST /api/auth/mfa/confirm`.

### 2.4 `/invitations/accept` — Accept User Invitation (`W2`)
- **Nuxt UI:** `UAuthForm` (inside `auth` layout's `UPageCard`), `:fields` (`name`, `password`, `confirmPassword`), `#validation` (`UAlert`).
- **API:** `POST /api/auth/invitations/accept`.

### 2.5 `/settings/security` — Security & API Keys (`W2`, Layout: `app`)
- **Nuxt UI:** `UCard`, `UForm`, `UFormField`, `UInput`, `UTable`, `UButton`, `UModal`, `UAlert`.
- **API:** `POST /api/auth/password`, `POST /api/auth/api-keys`, `POST /api/auth/api-keys/:id/revoke`.
