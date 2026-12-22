# SAMUD ERP Commercial License

SAMUD ERP uses an **Open Core** licensing model:

1. **Core Platform (`Apache-2.0`):**
   - `packages/core`
   - `packages/engine`
   - `packages/shared`
   - Base runtime shell in `apps/api` and `apps/web`
   These components are licensed under the Apache License, Version 2.0 (see `LICENSE`).

2. **Commercial Modules & Enterprise Features (Proprietary / Commercial):**
   The following components require an active **Pro** or **Enterprise** subscription (SaaS) or a valid signed **SAMUD Commercial License Key** (`NX1.*`) for self-hosted deployments:
   - Official Thai Business & Compliance Starter Packs (`apps/api/packs/th_*.json`: Accounting VAT/WHT, Sales, CRM, Purchasing, Inventory)
   - AI Studio Copilot (`/studio/copilot` and `/api/studio/copilot`)
   - Enterprise Platform Tenant Control Plane (`/platform/tenants` and `/api/platform/tenants/*`)
   - Pack Export & Marketplace distribution tooling
   - Extended multi-company & user quotas beyond Starter limits (3 users, 1 company)

3. **Evaluation & Trial:**
   - A 14-day Pro trial is available for evaluation.
   - Upon license expiration, deployments enter a grace period and degrade to Starter limits without restricting read/export access to existing tenant data.
