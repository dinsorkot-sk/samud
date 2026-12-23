# SAMUD ERP

**Metadata-driven No-Code/Low-Code ERP & Thai SME Accounting Platform**

[English](#english) · [ภาษาไทย](#ภาษาไทย) · [User Manual (`/docs`)](apps/web/app/pages/docs/index.vue) · [Build Your Own Module](docs/build-your-own-module.md) · [Commercial License](LICENSE-COMMERCIAL.md)

[![Core License](https://img.shields.io/badge/core%20license-Apache--2.0-blue.svg)](LICENSE)
[![Commercial Modules](https://img.shields.io/badge/commercial-Thai%20Packs%20%26%20AI-cobalt.svg)](LICENSE-COMMERCIAL.md)
[![Stack](https://img.shields.io/badge/stack-Nuxt%204%20%7C%20NestJS%20%7C%20PostgreSQL%2FPGlite-0f172a.svg)](#architecture)

---

<a id="english"></a>

## English

SAMUD ERP is a multi-tenant, metadata-driven ERP platform built for growing businesses and Thai SMEs. Instead of hardcoding business models, its engine dynamically generates schemas, access controls, workflows, and multi-view UIs from metadata—paired with official Thai accounting/operations starter packs and an AI Studio Copilot.

### Key Capabilities

- **No-Code Studio & AI Copilot:** Create custom models (`x_*`), typed fields, computed expressions (`NX-Expr`), workflow buttons, menus, and views via `/studio/models`, `/studio/views`, or natural language in `/studio/copilot`. See [Build Your Own Module](docs/build-your-own-module.md) for Studio, Starter Packs, and `ModuleManifest` development.
- **Multi-View Dynamic Workspace:** Explore any model in **List**, **Kanban**, **Pivot**, **Graph**, or **Form** views, with `Ctrl+K` / `Cmd+K` Command Palette, Chatter Activities, and Attachment previews.
- **Thai SME Starter Packs:** Idempotent data-only packs (`th_accounting`, `th_product`, `th_inventory`, `th_sales`, `th_purchasing`, `th_crm`) supporting 7% VAT, full tax invoices (13-digit Tax ID & branch), credit/debit notes, withholding tax (WHT), and payment reconciliation.
- **Multi-Tenant SaaS & Self-Hosting:** Runs on embedded **PGlite** (zero-config per tenant) or **PostgreSQL 17**, with a Platform Tenant Control Plane (`/platform/tenants`) and offline-verifiable **Ed25519 (`NX1.*`)** commercial licensing.
- **Security & Bilingual UI:** Role/record ACLs, TOTP 2FA/MFA, scoped API keys, token-scoped external Portal (`/portal`), and built-in **English / Thai (`EN`/`TH`)** i18n.

### Quick Start

Prerequisites: Node.js per `.node-version` and `pnpm` per `packageManager` in `package.json`.

```sh
pnpm install --frozen-lockfile
cp apps/api/.env.example apps/api/.env
pnpm dev
```

- **Web App:** <http://localhost:3000> (includes `/docs` User Manual and `/updates` Changelog)
- **API Server:** <http://localhost:3001> (`curl -fsS http://localhost:3001/health` → `{"status":"ok"}`)

### Architecture

| Package / App | Stack | Responsibility |
|---|---|---|
| `apps/web` | Nuxt 4, Nuxt UI v4, Tailwind CSS v4 | SaaS onboarding, dynamic workspace, Studio builder, Admin & Docs (`EN`/`TH`) |
| `apps/api` | NestJS, Zod, Playwright PDF, Nodemailer | HTTP adapter, auth/MFA, packs, AI Copilot, licensing, tenant backup |
| `packages/engine` | TypeScript, PGlite / `pg`, QuickJS (`NX-Expr`) | Metadata ORM, domain compiler, ACL/record rules, workflow, UI metadata |
| `packages/core` | TypeScript | Domain business rules and use-case interfaces |
| `packages/shared` | TypeScript, Zod | Shared types, validation schemas, and API contracts |

### Common Operations & Checks

```sh
# Provision initial admin password for a tenant (after build)
pnpm build
pnpm --filter @samud/api auth:provision dev admin

# Back up every tenant (stop the API first with PGlite); restore: docs/deployment-guide.md
pnpm --filter @samud/api tenant:backup backup-all /secure/samud-backups

# Issue an offline Ed25519 commercial license key
pnpm --filter @samud/api license:issue --edition pro --holder "Acme Co." --private-key-file /secure/ed25519.pem

# Verify repository health
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

### Licensing

SAMUD ERP uses an **Open Core** model:
- **Core Platform** (`packages/core`, `packages/engine`, `packages/shared`, base runtime): [Apache-2.0](LICENSE)
- **Commercial Modules** (Official Thai Starter Packs `apps/api/packs/th-*.json`, AI Studio Copilot, Tenant Control Plane, Pack Export): [LICENSE-COMMERCIAL.md](LICENSE-COMMERCIAL.md)

---

<a id="ภาษาไทย"></a>

## ภาษาไทย

**SAMUD ERP** คือแพลตฟอร์ม ERP และระบบบัญชีสำหรับ SME ไทยแบบ **No-Code/Low-Code** ที่ขับเคลื่อนด้วย Metadata Engine สามารถสร้าง Model, ฟิลด์, สิทธิ์การใช้งาน, เวิร์กโฟลว์ และหน้าจออัตโนมัติโดยไม่ต้องเขียนโค้ดซ้ำซ้อน พร้อมแพ็กเกจมาตรฐานไทยและ AI Studio Copilot

### จุดเด่นของระบบ

- **No-Code Studio & AI Copilot:** สร้าง Custom Model (`x_*`), ฟิลด์, สูตรคำนวณ (`NX-Expr`), ปุ่มอนุมัติ และเมนูผ่าน `/studio/models`, `/studio/views` หรือพิมพ์สั่งภาษาธรรมชาติใน `/studio/copilot`
- **Workspace 5 มุมมอง:** ใช้งานข้อมูลได้ทั้งแบบ **List**, **Kanban**, **Pivot**, **Graph** และ **Form** พร้อมปุ่มค้นหาด่วน `Ctrl+K` / `Cmd+K`, Chatter Activities และพรีวิวไฟล์แนบ
- **Thai Starter Packs:** แพ็กเกจมาตรฐาน (`th_accounting`, `th_product`, `th_inventory`, `th_sales`, `th_purchasing`, `th_crm`) รองรับ VAT 7%, ใบกำกับภาษีเต็มรูป, ใบลดหนี้/เพิ่มหนี้, หัก ณ ที่จ่าย (WHT) และหน้ากระทบยอดรับชำระ (`/app/reconciliation`)
- **พร้อมใช้ทั้ง SaaS และ Self-Host:** รองรับ **PGlite** (แยกฐานข้อมูลต่อ tenant อัตโนมัติ) และ **PostgreSQL 17** พร้อมระบบ **Ed25519 License Key (`NX1.*`)** ที่ตรวจสิทธิ์แบบ Offline ได้ 100%
- **ความปลอดภัยและหลายภาษา (i18n):** ควบคุมสิทธิ์ระดับ Model/Record, เปิด 2FA (TOTP MFA), ออก API Key, แชร์ลิงก์ Customer Portal (`/portal`) และสลับภาษา **ไทย / อังกฤษ (`TH`/`EN`)** ได้ทันที

### เริ่มต้นใช้งานด่วน

```sh
pnpm install --frozen-lockfile
cp apps/api/.env.example apps/api/.env
pnpm dev
```

- **หน้าเว็บ:** <http://localhost:3000> (มีคู่มือการใช้งานที่ `/docs` และบันทึกอัปเดตที่ `/updates`)
- **API:** <http://localhost:3001> (ตรวจสอบด้วย `curl -fsS http://localhost:3001/health`)

### คำสั่งดูแลระบบและตรวจโค้ด

```sh
# ตั้งรหัสผ่าน admin ครั้งแรกของ tenant
pnpm build
pnpm --filter @samud/api auth:provision dev admin

# สำรองข้อมูลทุก tenant (ถ้าใช้ PGlite ให้หยุด API ก่อน) วิธีกู้คืนอยู่ใน docs/deployment-guide.md
pnpm --filter @samud/api tenant:backup backup-all /secure/samud-backups

# ตรวจสอบคุณภาพโค้ดทั้งหมด
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

### สิทธิ์การใช้งาน (Licensing)

- **Core Platform:** เผยแพร่ภายใต้สัญญาอนุญาต [Apache-2.0](LICENSE)
- **Commercial Modules (Thai Starter Packs / AI Copilot / Control Plane):** อยู่ภายใต้ [LICENSE-COMMERCIAL.md](LICENSE-COMMERCIAL.md) (รองรับทั้ง SaaS และ Offline License Key `NX1.*` ที่หน้า `/admin/billing`)
