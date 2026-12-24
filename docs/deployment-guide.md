# SAMUD ERP v1.0 — Production Deployment Guide (EN / TH)

คู่มือการติดตั้งและดูแลรักษาระบบ **SAMUD ERP** สำหรับสภาพแวดล้อม Production (ภาษาอังกฤษและภาษาไทย)

---

## 1. Production Architecture / สถาปัตยกรรมระบบ Production

SAMUD ERP runs as four logical components backed by **PostgreSQL 17** using a **database-per-tenant** isolation model (`samud_<tenant>`):

ระบบ SAMUD ERP ประกอบด้วย 4 ส่วนหลัก โดยใช้ฐานข้อมูล **PostgreSQL 17** แบบแยกฐานข้อมูลต่อหนึ่ง Tenant (`samud_<tenant>`) เพื่อความปลอดภัยสูงสุด:

```text
                    ┌──────────────────────────┐
   HTTPS (443) ───▶ │  Reverse Proxy / Ingress │ (TLS termination, HSTS, rate limit)
                    └──────┬────────────┬──────┘
                           │            │
              ┌────────────▼──┐      ┌──▼────────────────┐
              │   Nuxt Web    │      │    NestJS API     │
              │  (apps/web)   │─────▶│    (apps/api)     │
              │  Node SSR     │      │  Stateless Pods   │
              └───────────────┘      └──┬─────────────┬──┘
                                        │             │
                      ┌─────────────────▼──┐     ┌────▼───────────────────┐
                      │   PostgreSQL 17    │     │  Scheduler Worker      │
                      │  (samud_<tenant>    │◀────│  (SAMUD_SCHEDULER=1)    │
                      │   per tenant DB)   │     │  ir.cron / automations │
                      └────────────────────┘     └────────────────────────┘
```

- **NestJS API (`apps/api`):** Stateless HTTP API serving `/api/*`, `/health`, Studio, Pack applier, Auth/MFA, and Playwright PDF rendering.
- **Nuxt Web (`apps/web`):** Built Nuxt 3 SSR server (`.output/server/index.mjs`) serving the public site, dynamic ERP workspace, Studio, and Admin Console.
- **PostgreSQL 17:** Primary database server. The configured database role must have `CREATEDB` so new tenant databases (`samud_<tenant>`) can be provisioned on first use.
- **Scheduler Worker:** Runs `ir.cron`, time-based automations, outbound webhook delivery, and transient record cleanup. Enable `SAMUD_SCHEDULER=1` on one or more API replicas (jobs are claimed atomically so multiple instances are safe).

---

## 2. Required Environment Variables / ตัวแปรสภาพแวดล้อมที่จำเป็น

Copy `apps/api/.env.example` as your starting template. Never enable `SAMUD_DEV_AUTH=1` in production.

คัดลอกไฟล์ `apps/api/.env.example` เป็นต้นแบบ และ **ห้ามเปิด `SAMUD_DEV_AUTH=1` ใน Production เด็ดขาด**

| Variable | Required | Production Example | Description (EN / TH) |
| --- | --- | --- | --- |
| `PORT` | Yes | `3001` | API listen port / พอร์ตของเซิร์ฟเวอร์ API |
| `SAMUD_DB` | Yes | `postgres` | Database driver (`postgres` for production; `pglite` is dev/CI only) / ไดรเวอร์ฐานข้อมูล (ใช้ `postgres` สำหรับ Production) |
| `SAMUD_PG_URL` | Yes | `postgres://samud:STRONG_PW@pg:5432/postgres` | PostgreSQL 17 admin connection URL (role requires `CREATEDB`) / URL เชื่อมต่อ PostgreSQL 17 (สิทธิ์ `CREATEDB`) |
| `SAMUD_TENANTS` | Yes | `acme,subsidiary` | Comma-separated allowlist of tenant slugs / รายชื่อ Tenant ที่อนุญาต (คั่นด้วยจุลภาค) |
| `SAMUD_MODULES` | Yes | `base,mail,report` | Platform modules installed per tenant (`report` requires Playwright Chromium) / โมดูลแพลตฟอร์มพื้นฐาน |
| `SAMUD_DEV_AUTH` | Yes | `0` | Must be `0` in production to enforce bearer tokens / ต้องเป็น `0` เสมอใน Production |
| `SAMUD_SCHEDULER` | Yes | `1` | Enable background cron & time automations / เปิดใช้งานตัวรันงานตั้งเวลาอัตโนมัติ |
| `SAMUD_SCHEDULER_INTERVAL_MS` | No | `60000` | Poll interval in ms (`100..3600000`) / รอบเวลาตรวจสอบงาน (มิลลิวินาที) |
| `SAMUD_TRANSIENT_RETENTION_SECONDS` | Recommended | `3600` | Auto-cleanup age for transient wizard records / ระยะเวลาเก็บข้อมูลชั่วคราวก่อนลบอัตโนมัติ |
| `SAMUD_PORTAL_MODELS` | Optional | `x_sale_order,x_sale_invoice` | Comma-separated models eligible for read-only Customer Portal links / โมเดลที่อนุญาตให้แชร์ลิงก์ Portal |
| `SAMUD_WEBHOOK_DESTINATIONS` | Optional | `{}` | JSON map of admin-managed HTTPS webhook URLs & secrets per tenant / การตั้งค่า Webhook ปลายทาง |
| `SAMUD_ROUTING_URL` | Optional | `http://valhalla:8002` | Valhalla (3.5.0 or later) route server for route choices in field tracking. Empty = off. Receives coordinates only. Run your own server for daily work; the public OpenStreetMap server is for trials / เซิร์ฟเวอร์คำนวณเส้นทาง Valhalla รุ่น 3.5.0 ขึ้นไป (ไม่ใส่ = ปิด) ได้รับเฉพาะพิกัด ใช้งานจริงควรตั้งเซิร์ฟเวอร์เอง |
| `SAMUD_ROUTING_CLIENT_ID` | Optional | `my-erp` | Sent as `X-Client-Id` when the route server asks for one / ชื่อผู้เรียกใช้ หากเซิร์ฟเวอร์เส้นทางต้องการ |
| `SAMUD_SMTP_TENANT` / `HOST` / `PORT` / `FROM` / `USER` / `PASSWORD` | Recommended | `smtp.example.com:587` | Outbound SMTP relay for user invitations & mail templates (port `465` uses implicit TLS) / ตั้งค่า SMTP สำหรับส่งอีเมลเชิญผู้ใช้และเอกสาร |

### Build & Start Commands / คำสั่ง Build และเริ่มระบบ

```bash
# 1. Install dependencies & build all packages
pnpm install --frozen-lockfile
pnpm build

# 2. (If using SAMUD_MODULES=base,mail,report) Ensure Playwright Chromium is installed
pnpm --filter @samud/api exec playwright install chromium

# 3. Start NestJS API
NODE_ENV=production node apps/api/dist/main.js

# 4. Start Nuxt Web (point NUXT_PUBLIC_API_BASE to your API URL)
#    NUXT_PUBLIC_SIGNUP_OPEN=false hides sign-up in the web app; also block POST /api/platform/signup at your proxy
HOST=0.0.0.0 PORT=3000 node apps/web/.output/server/index.mjs
```

---

## 3. Initial Tenant Setup & Official Thai Starter Pack Dependency Order

### การตั้งค่า Tenant เริ่มต้นและลำดับการติดตั้ง Official Thai Starter Packs (14 Packs)

After starting the API, sign in as a **Settings Administrator** (`base.group_system`) and apply the official Thai starter packs via `/admin/company` or `POST /api/packs/<name>/apply` with `{ "params": { "company": <res.company id> } }`.

Packs **must** be applied in dependency order (Tier 1 → Tier 4):

หลังจากเริ่มระบบ ให้เข้าสู่ระบบด้วยสิทธิ์ **Settings Administrator** และติดตั้งแพ็กมาตรฐานไทยตามลำดับความสัมพันธ์ด้านล่าง (ห้ามข้ามลำดับ):

| Tier | Pack Name | File (`apps/api/packs/`) | Required Prerequisite Packs | Domain / หมวดงาน |
| :---: | --- | --- | --- | --- |
| **1** | `th_accounting` | `th-accounting.json` | *(none)* | Thai Chart of Accounts, VAT 7%, WHT, Tax Invoices, Credit/Debit Notes, Journals, Bank Rec |
| **1** | `th_product` | `th-product.json` | *(none)* | Product Templates/Variants, UoM, Thai Tax Seeds |
| **1** | `th_hr` | `th-hr.json` | *(none)* | Employees, Departments, Contracts, Attendance, Leave |
| **2** | `th_inventory` | `th-inventory.json` | `th_product`, `th_accounting` | Warehouses, Locations, Pickings, Lots/Serials, Reordering |
| **2** | `th_payroll` | `th-payroll.json` | `th_accounting`, `th_hr` | Thai Payroll Runs, Payslips, SSO & PND Tax Brackets |
| **2** | `th_project` | `th-project.json` | `th_accounting` | Projects, Tasks, Timesheets |
| **3** | `th_sales` | `th-sales.json` | `th_product`, `th_accounting`, `th_inventory` | Quotations, Sales Orders, Deliveries, Sales Invoices, Pricelists |
| **3** | `th_purchasing` | `th-purchasing.json` | `th_product`, `th_accounting`, `th_inventory` | RFQs, Purchase Orders, Receipts, Vendor Bills, Credit Requests |
| **3** | `th_pos` | `th-pos.json` | `th_accounting`, `th_product`, `th_inventory` | Point of Sale Config, Sessions, POS Orders |
| **3** | `th_mrp` | `th-mrp.json` | `th_accounting`, `th_product`, `th_inventory` | Bills of Materials (BoM), Workcenters, Manufacturing & Work Orders |
| **4** | `th_crm` | `th-crm.json` | `th_sales` | CRM Pipeline Stages, Leads/Opportunities, Activities |
| **4** | `th_ecommerce` | `th-ecommerce.json` | `th_sales`, `th_product`, `th_inventory` | Online Storefront Catalog, Cart/Checkout Orders *(Wave-10 Expansion)* |
| **4** | `th_helpdesk` | `th-helpdesk.json` | `th_crm` (or `th_sales`) | Support Tickets, SLA Policies, Customer Portal *(Wave-10 Expansion)* |
| **4** | `th_marketing` | `th-marketing.json` | `th_crm` | Campaigns, Mailing Lists, Lead Attribution *(Wave-10 Expansion)* |

> **Upgrade Safety / การอัปเกรดแพ็ก:** Re-applying a pack is idempotent (`noupdate` records preserve admin edits). Downgrading to an older pack version is automatically refused by the engine.

---

## 4. Backup & Restore / การสำรองและกู้คืนข้อมูล

One command backs up **every workspace**, including those made by sign-up, checks each copy, and keeps the 14 newest sets
(`SAMUD_BACKUP_KEEP` changes this):

คำสั่งเดียวสำรอง **ทุกร้าน** รวมร้านที่สมัครเอง ตรวจว่าสำเนาเปิดได้จริง และเก็บ 14 ชุดล่าสุด (เปลี่ยนได้ที่ `SAMUD_BACKUP_KEEP`):

```bash
pnpm --filter @samud/api tenant:backup backup-all /secure/samud-backups
```

- Run it with the same environment variables as the API, with **full paths** in `SAMUD_DATA_DIR` and `SAMUD_REGISTRY_DIR`
  (the folder of `platform-tenants.json`, the list of sign-ups; default: the data folder).
- It ends with an error code if any workspace failed or its data is gone. The set then keeps the ending `.partial`, does
  not count as a backup, and no old set is removed. Let your scheduler alert on the error code.
- A workspace in an older set that is no longer on the server also counts as failed, in case the settings point to the
  wrong server. If you removed it on purpose, or it is an unused leftover, name it in `SAMUD_BACKUP_IGNORE`
  (comma-separated). A named workspace that is in use again (listed, with data) is still saved.
- The set also holds the list of sign-ups and the licence activated in the app (`license.json`).
- **PostgreSQL:** the server can stay on. `pg_dump` of the same major version or newer must be on `PATH`.
- **PGlite:** stop the API first (it is one process that owns the files), start it again afterwards.
- Keep a copy on **another machine or storage**. The folder contains customer data: encrypt it.
- Keep `SAMUD_AUTH_KEYRING` in a password manager. It is **not** in the backup, and data encrypted with it cannot be
  read without it.

### Restore / การกู้คืน

A restore never writes over the live data. การกู้คืนจะไม่เขียนทับข้อมูลที่ใช้งานอยู่

```bash
# PGlite: every workspace into a new folder, then stop the API and set SAMUD_DATA_DIR to it
pnpm --filter @samud/api tenant:backup recover-all /secure/samud-backups/samud-20261223-010000 /srv/samud-restored

# PostgreSQL: one workspace into a separate recovery cluster (SAMUD_DB=postgres and SAMUD_PG_URL must be set too)
SAMUD_RECOVERY_PG_URL="postgres://samud:STRONG_PW@recovery:5432/postgres" \
  pnpm --filter @samud/api tenant:backup recover-postgres acme /secure/samud-backups/samud-20261223-010000/acme
```

Then copy `platform-tenants.json` from the backup to `SAMUD_REGISTRY_DIR` (always for PostgreSQL; for PGlite only if you
set that variable). Without it, workspaces made by sign-up cannot be opened. For PostgreSQL also copy `license.json`, if the
backup has one, to `SAMUD_DATA_DIR`.

- **Schedule:** daily, plus PostgreSQL WAL archiving (PITR) if losing a day is too much.
- **Restore drill:** at least monthly, restore the newest set, sign in, and compare the Trial Balance with the live one.

---

## 5. Security Hardening Checklist / รายการตรวจสอบความปลอดภัย

- [ ] **TLS & Reverse Proxy:** Terminate TLS 1.2/1.3 at your reverse proxy (Nginx/Caddy/Cloudflare/ALB) and enforce HTTPS + HSTS.
- [ ] **Disable Dev Auth:** Confirm `SAMUD_DEV_AUTH=0` in all production environments.
- [ ] **Enforce MFA (TOTP):** Require all `base.group_system` administrators and accounting/finance users to enroll TOTP MFA (`/mfa/enroll`).
- [ ] **Least-Privilege RBAC:** Assign users only the pack groups they need (e.g., `th_sales.user`, `th_accounting.user`) rather than `base.group_system`.
- [ ] **Database Credentials:** Use strong, unique PostgreSQL credentials stored in a secrets manager; restrict PostgreSQL port `5432` to private VPC subnets only.
- [ ] **e-Tax Certificates:** Store live Thai Revenue Department `.p12` certificates and passphrases in a dedicated secrets vault, never in Git or plain `.env` files.
- [ ] **SMTP TLS:** Use authenticated SMTP over STARTTLS (`587`) or implicit TLS (`465`).

---

## 6. Monitoring & Healthchecks / การเฝ้าระวังและตรวจสอบสถานะระบบ

| Check Target | Endpoint / Method | Expected Response |
| --- | --- | --- |
| **API Liveness / Readiness** | `GET /health` | HTTP `200 OK` with `{"status":"ok"}` (`apps/api/src/health/health.controller.ts`) |
| **Web SSR Liveness** | `GET /login` | HTTP `200 OK` (HTML response) |
| **PostgreSQL Connectivity** | `pg_isready -h pg -p 5432` | Exit code `0` (`accepting connections`) |
| **Scheduler Health** | Monitor API logs for `SAMUD_SCHEDULER` tick errors & `ir.cron` lag | Zero unhandled cron/webhook failures |
| **PDF Renderer Pressure** | Monitor HTTP `503` (queue) and `500` (renderer broken) responses on report PDF endpoints | Prints queue per API process (20 waiting, 30 s each); scale API replicas or dedicate a report-rendering instance if `503` spikes |
