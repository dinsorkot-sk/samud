<script setup lang="ts">
definePageMeta({
  layout: 'default',
});

useSeoMeta({
  title: 'Updates & Changelog — SAMUD ERP',
  description: 'บันทึกการอัปเดตและพัฒนาการของแพลตฟอร์ม SAMUD ERP ตั้งแต่ Engine Core, Thai Starter Packs จนถึง AI Studio Copilot',
});

interface ChangelogEntry {
  id: string;
  category: 'web' | 'packs' | 'platform' | 'engine';
  version: string;
  title: string;
  description: string;
  date: string;
  badge: {
    label: string;
    color: 'primary' | 'secondary' | 'info' | 'warning' | 'neutral' | 'success';
    variant?: 'solid' | 'outline' | 'soft' | 'subtle';
  };
  highlights: string[];
  to?: string;
}

const selectedCategory = ref<'all' | ChangelogEntry['category']>('all');
const { t } = useI18n();

const categoryFilters = computed<{ key: 'all' | ChangelogEntry['category']; label: string }[]>(() => [
  { key: 'all', label: t('updates.catAll') },
  { key: 'platform', label: t('updates.catPlatform') },
  { key: 'packs', label: t('updates.catPacks') },
  { key: 'web', label: t('updates.catWeb') },
  { key: 'engine', label: t('updates.catEngine') },
]);

const entries: ChangelogEntry[] = [
  {
    id: 'v1.0.0',
    category: 'platform',
    version: 'v1.0.0',
    title: 'v1.0 GA: Website Builder & eCommerce (PromptPay/Omise), Helpdesk, Email Marketing & Production Audit',
    description: 'เปิดตัว SAMUD ERP v1.0.0 GA ครบ 14 Official Thai Starter Packs แบบ Data-only 100% พร้อมร้านค้าออนไลน์ (/shop), ระบบ Helpdesk SLA, แคมเปญอีเมล และรายงานตรวจสอบความปลอดภัย/ประสิทธิภาพพร้อมคู่มือ Production สองภาษา',
    date: '2026-12-19',
    badge: {
      label: 'Latest · v1.0.0 GA',
      color: 'primary',
      variant: 'subtle',
    },
    highlights: [
      'Website Builder & eCommerce (th_ecommerce 1.0.0 & /shop): จัดการหน้าเว็บไซต์สาธารณะ (x_web_page), ตะกร้าสินค้าและใบสั่งซื้อออนไลน์ (x_ecom_order / ECOM/) เชื่อมต่อ PromptPay EMVCo QR และ Omise Payment Connector (/api/connectors/payments/*) พร้อมหน้าจอหน้าร้าน (/shop) และสร้างใบสั่งขายอัตโนมัติใน th_sales',
      'Helpdesk & SLA (th_helpdesk 1.0.0): จัดการทีมซัพพอร์ต (x_helpdesk_team), นโยบาย SLA (x_helpdesk_sla), ทิกเก็ตลูกค้า (x_helpdesk_ticket / TKT/) บนบอร์ด Kanban พร้อม Scheduled Action (ir.cron) ตรวจสอบทิกเก็ตเกินกำหนด SLA อัตโนมัติ',
      'Email Marketing (th_marketing 1.0.0): จัดการรายชื่อผู้รับ (x_mailing_list), รายชื่อติดต่อพร้อมสถานะ opt-out (x_mailing_contact), แคมเปญและรายการส่งอีเมล (x_mailing_campaign, x_mailing / MAIL/) พร้อมรายงานสรุปและปุ่มส่งแคมเปญแบบกำหนดสิทธิ์',
      'GA Security & Performance Audit + Bilingual Docs: รายงานตรวจสอบความปลอดภัยและประสิทธิภาพแบบ Multi-tenant พร้อมชุดทดสอบโหลดและคู่มือการติดตั้ง Production ภาษาไทย/อังกฤษ',
    ],
    to: '/shop',
  },
  {
    id: 'v0.9.0',
    category: 'packs',
    version: 'v0.9.0',
    title: 'v0.9: Offline-Capable POS (ABB Tax Invoice) & Manufacturing (BoM / MRP)',
    description: 'เพิ่ม 2 Official Thai Starter Packs แบบ Data-only 100% (รวม 11 แพ็ก) พร้อมหน้าจอขายหน้าร้านแบบออฟไลน์ (/app/pos) และระบบผลิตครบวงจรเชื่อมต่อคลังสินค้าและบัญชีอัตโนมัติ',
    date: '2026-12-18',
    badge: {
      label: 'v0.9.0',
      color: 'neutral',
      variant: 'subtle',
    },
    highlights: [
      'ขายหน้าร้านออฟไลน์ (th_pos 1.0.0 & /app/pos): เปิด-ปิดกะการขาย (POS/), คิดเงินสด/PromptPay/บัตรพร้อมคำนวณ VAT 7% และเงินทอน, ออกใบกำกับภาษีอย่างย่อ (ABB/ · VAT INCLUDED), เก็บคิวบิลออฟไลน์บนเบราว์เซอร์และซิงก์เข้า ERP อัตโนมัติเมื่อออนไลน์ พร้อมลงบัญชีแยกประเภทอัตโนมัติ (Dr 1110 / Cr 4100 / Cr 2150)',
      'ระบบผลิตและวางแผนการผลิต (th_mrp 1.0.0): จัดการศูนย์งาน (x_mrp_workcenter), สูตรการผลิตและแตก BoM อัตโนมัติ (x_mrp_bom, x_mrp_bom_line), ใบสั่งผลิตและใบงาน (MO/, WO/), เบิกวัตถุดิบและรับสินค้าสำเร็จรูปเข้าคลัง (th_inventory) พร้อมต้นทุน AVCO และการตรวจใบสั่งผลิตเกินกำหนดอัตโนมัติผ่าน Scheduled Action (ir.cron)',
    ],
    to: '/app/pos',
  },
  {
    id: 'v0.8.0',
    category: 'packs',
    version: 'v0.8.0',
    title: 'v0.8: HR, Thai Payroll (SSO / ภ.ง.ด.1) & Projects/Timesheets Starter Packs',
    description: 'เพิ่ม 3 Official Thai Starter Packs แบบ Data-only 100% ครอบคลุมงานบุคคล เงินเดือนไทย และบริหารโครงการพร้อมบันทึกเวลาและวางบิลอัตโนมัติ',
    date: '2026-12-18',
    badge: {
      label: 'v0.8.0',
      color: 'neutral',
      variant: 'subtle',
    },
    highlights: [
      'งานบุคคล (th_hr 1.0.0): จัดการพนักงาน (x_hr_employee), แผนก (x_hr_department), สัญญาจ้าง (x_hr_contract), ประเภทและใบลา (x_hr_leave_type, x_hr_leave พร้อมสิทธิ์อนุมัติ HR Manager) และบันทึกเวลาทำงาน/โอที (x_hr_attendance) รองรับแยกข้อมูลตามบริษัท',
      'เงินเดือนไทย (th_payroll 1.0.0): คำนวณประกันสังคม (SSO) และภาษีเงินได้บุคคลธรรมดา (PIT) 8 ขั้นแบบ data-driven จากตารางในแพ็ก พร้อมรอบเงินเดือน/สลิป (x_payroll_run, x_payslip), รายงาน ภ.ง.ด.1 รายเดือน / ภ.ง.ด.1ก รายปี, พิมพ์สลิป PDF ไทย/อังกฤษ, รายการจ่ายธนาคาร (Bank Payment File) และลงบัญชีแยกประเภทอัตโนมัติ (GL Posting)',
      'บริหารโครงการและเวลาทำงาน (th_project 1.0.0): จัดการโครงการ (x_project), งานบนบอร์ด Kanban (x_project_task, x_project_stage), บันทึกเวลาทำงาน (x_timesheet) พร้อมตาราง Pivot และปุ่มสร้างใบแจ้งหนี้ลูกค้า (x_move) จาก timesheet ที่อนุมัติแล้วพร้อมป้องกันการวางบิลซ้ำ',
    ],
    to: '/studio/marketplace',
  },
  {
    id: 'v0.7.0',
    category: 'platform',
    version: 'v0.7.0',
    title: 'v0.7: Report Designer, Automation Studio & Integrations (XLSX, Webhooks, Thai e-Tax)',
    description: 'เปิดตัวเครื่องมือออกแบบรายงาน PDF ภาษาไทย (Sarabun), สตูดิโอระบบอัตโนมัติ (Scheduled Actions / Rules / Server Actions), และศูนย์เชื่อมต่อระบบพร้อม XLSX Import/Export และตัวเชื่อมต่อ ETDA Thai e-Tax Invoice XML',
    date: '2026-12-18',
    badge: {
      label: 'v0.7.0',
      color: 'neutral',
      variant: 'subtle',
    },
    highlights: [
      'Report & Print Designer (/studio/reports): ออกแบบเทมเพลต PDF แบบกำหนดหัว/ท้ายกระดาษ (header_html / footer_html), พรีวิวสดจากข้อมูลจริง และฝังฟอนต์ภาษาไทย Sarabun WOFF2 ออฟไลน์แบบปลอดภัยภายใต้ CSP data-only',
      'Automation Studio (/studio/automation/advanced): จัดการ Scheduled Actions (ir.cron) พร้อมปุ่ม Run Now (ir.cron.run_now) และติดตามสถานะ last_run / last_error, Automated Rules (ir.automation) ทั้ง 6 triggers และ Server Actions (ir.actions.server) ทั้ง 13 ประเภท',
      'XLSX Export & Column-Mapping Import: ส่งออกข้อมูลเป็น Excel (.xlsx) พร้อมป้องกัน formula injection และนำเข้า CSV/XLSX พร้อมพรีวิวแถวตัวอย่างและจับคู่คอลัมน์ก่อน Dry-Run/Commit',
      'Integrations Console (/admin/integrations): จัดการ Incoming Webhooks, Outgoing Webhooks (HMAC) และ REST API Keys ครบในหน้าเดียวสำหรับผู้ดูแลระบบ',
      'Thai e-Tax Invoice Connector (ETDA v2.0): เพิ่ม endpoint /api/connectors/etax/invoice/:id/validate และ /xml สำหรับตรวจสอบเลขผู้เสียภาษี 13 หลัก/รหัสสาขา 5 หลัก และสร้าง XML มาตรฐานกรมสรรพากร (388/81/80) ใน apps/api โดยไม่ปนตรรกะธุรกิจใน engine',
    ],
    to: '/studio/reports',
  },
  {
    id: 'v0.6.0',
    category: 'packs',
    version: 'v0.6.0',
    title: 'v0.6: Full Sales, Purchasing & Inventory Flows, Thai Tax Compliance & E2E Hardening',
    description: 'ครบวงจรขาย-ซื้อ-คลัง-CRM พร้อมลงบัญชีอัตโนมัติ มาตรฐานภาษีไทยครบชุด และผ่านการทดสอบบน PostgreSQL จริงและ Playwright E2E กว่า 85 เคส',
    date: '2026-12-18',
    badge: {
      label: 'v0.6.0',
      color: 'neutral',
      variant: 'subtle',
    },
    highlights: [
      'สินค้าและราคา (th_product 1.1.0): สินค้า, ตัวเลือก (variants), pricelist, หน่วยนับ (UoM), ภาษีรายบรรทัด และ opt-in archive',
      'ระบบขายครบวงจร (th_sales 1.14.0): ใบเสนอราคา → SO → ส่งของ → ใบแจ้งหนี้ (เลขรัน no-gap) → ลงบัญชีแยกประเภทอัตโนมัติ (#168) → รับชำระและกระทบยอด พร้อมรองรับสกุลเงินต่างประเทศและ reprice รายการขนาดใหญ่',
      'ระบบซื้อครบวงจร (th_purchasing 1.6.0): RFQ → PO → รับของ → บิลผู้ขาย (3-way match) → ใบลดหนี้ผู้ขาย (VCN/) และสะพานบัญชี GR/IR',
      'คลังสินค้า (th_inventory 2.4.0): คลัง/ตำแหน่งเก็บ, การเคลื่อนย้ายสต็อก, ต้นทุนถัวเฉลี่ย (AVCO), lot/serial, reorder rules และเลขที่ใบโอนแยกตามประเภทแบบ no-gap (IN/, OUT/, INT/, ADJ/)',
      'CRM (th_crm 1.3.0): lead scoring, activities, field-scoped record rules และสร้างใบเสนอราคาจาก opportunity',
      'มาตรฐานภาษีไทยและบัญชี (th_accounting 1.13.0): เลขที่เอกสารแยกตามสาขา (x_branch), ตรวจเลขผู้เสียภาษี 13 หลัก (check digit), กฎ CN/DN (CN-POSTED-LOCKED, ม.82/9), ลงบัญชีรับชำระ/WHT อัตโนมัติ, รายงาน ภ.พ.30 / งบทดลอง / P&L / งบดุล และพิมพ์ PDF ใบกำกับภาษี/ใบลดหนี้/ใบเพิ่มหนี้',
      'คุณภาพและความปลอดภัย: สิทธิ์ยกระดับเฉพาะ automation (run_as, ADR 0006), ติดตั้งแพ็กแบบ batch (ADR 0005), ผ่าน UAT บน PostgreSQL จริง (#23) และชุดทดสอบ Playwright E2E กว่า 85 เคส (#172, #173)',
    ],
    to: '/admin/company',
  },
  {
    id: 'v0.5.0',
    category: 'packs',
    version: 'v0.5.0',
    title: 'v0.5: Accounting Core, Thai Tax Reports & Bank Reconciliation',
    description: 'ยกระดับระบบบัญชีไทยแบบ Data-only ครบวงจร ทั้งผังบัญชี สมุดรายวัน วันปิดงวด ปีบัญชี งบการเงิน ภ.พ.30 / ภ.ง.ด.3/53 และนำเข้า statement ธนาคาร',
    date: '2026-12-07',
    badge: {
      label: 'v0.5.0',
      color: 'neutral',
      variant: 'subtle',
    },
    highlights: [
      'ผังบัญชี SME ไทย 14 บัญชี, สมุดรายวัน 5 เล่ม (SAL/PUR/BNK/CSH/MISC), เลขที่เอกสาร JE/BILL, วันปิดงวด (ir.date.lock) และปีบัญชี (x_fiscal_year)',
      'รายงานการเงินและภาษีไทย: งบทดลอง, งบกำไรขาดทุน, งบดุล, รายงานภาษีซื้อ-ขาย (ภ.พ.30) และรายงานภาษีหัก ณ ที่จ่าย (ภ.ง.ด.3 / ภ.ง.ด.53)',
      'นำเข้า Bank Statement (CSV) และจับคู่กระทบยอดในหน้า Reconciliation (/app/reconciliation)',
      'CI Gate ครบชุด: Engine Concept Guard, Lint/Typecheck/Test/Build และ Playwright E2E',
    ],
    to: '/app/reconciliation',
  },
  {
    id: 'v0.6.1',
    category: 'web',
    version: 'v0.6.1',
    title: 'User Manual (/docs), Layout Scrollbar & Navbar Polish',
    description: 'เพิ่มหน้าคู่มือการใช้งานฉบับสมบูรณ์ พร้อมแก้ไขปัญหา vertical scrollbar ซ้อนกันและปุ่ม sidebar toggle ซ้ำใน App Shell',
    date: '2026-12-06',
    badge: {
      label: 'v0.6.1',
      color: 'neutral',
      variant: 'subtle',
    },
    highlights: [
      'เพิ่มหน้า Docs & User Manual (/docs) พร้อมระบบค้นหา กรองหมวดหมู่ สารบัญ sticky และปุ่มคัดลอกคำสั่ง CLI',
      'นำ <UDashboardPanel> ชั้นในที่ซ้อนกันออกจากหน้า Admin, Platform และ Studio ทั้ง 10 หน้า และป้องกัน outer html scrollbar ใน layout: app',
      'ลบ <UDashboardSidebarToggle> ที่ซ้ำใน #leading ของ navbar ออกเหลือปุ่มเดียว',
    ],
    to: '/docs',
  },
  {
    id: 'v0.5.0',
    category: 'platform',
    version: 'v0.5.0',
    title: 'P3: AI Studio Copilot, Pack Export & Tenant Control Plane',
    description: 'ยกระดับการสร้างแอปและบริหารจัดการหลายองค์กรด้วย AI Copilot, ระบบ Export แพ็กเกจ และหน้าควบคุม Tenant',
    date: '2026-12-06',
    badge: {
      label: 'P3 · Platform & AI',
      color: 'info',
      variant: 'subtle',
    },
    highlights: [
      'AI Studio Copilot (/studio/copilot): พิมพ์คำสั่งภาษาธรรมชาติเพื่อร่าง Custom Model, Fields, Views และ Menu อัตโนมัติ',
      'Pack Marketplace & Export (/studio/marketplace): ส่งออกโครงสร้าง Studio เป็น JSON Pack เพื่อนำไปติดตั้งใน Workspace อื่นได้',
      'Tenant Control Plane (/platform/tenants): ตรวจสอบการใช้งาน, ขีดจำกัดผู้ใช้/บริษัท และจัดการสถานะ Active / Suspended ของแต่ละ Tenant',
    ],
    to: '/studio/copilot',
  },
  {
    id: 'v0.4.0',
    category: 'packs',
    version: 'v0.4.0',
    title: 'P2: Official Thai Starter Packs (5 Core Modules)',
    description: 'ชุดแพ็กเกจมาตรฐานสำหรับธุรกิจ SME ไทยแบบ Data-only ติดตั้งซ้ำได้โดยไม่ทับข้อมูลที่ปรับแต่งไว้',
    date: '2026-12-06',
    badge: {
      label: 'P2 · Thai Packs',
      color: 'success',
      variant: 'subtle',
    },
    highlights: [
      'เปิดตัว 5 Official Packs: th_accounting, th_sales, th_crm, th_purchasing และ th_inventory',
      'รองรับภาษีมูลค่าเพิ่ม 7% (VAT), ใบกำกับภาษีเต็มรูป (เลขผู้เสียภาษี 13 หลัก + สาขา), ใบลดหนี้/ใบเพิ่มหนี้ (CN/DN) และภาษีหัก ณ ที่จ่าย (WHT)',
      'ติดตั้งได้ทันทีจากหน้า Company Setup & Starter Packs (/admin/company) หรือ Marketplace',
    ],
    to: '/admin/company',
  },
  {
    id: 'v0.3.0',
    category: 'web',
    version: 'v0.3.0',
    title: 'P1: Multi-View Workspace, Command Palette & Chatter Plus',
    description: 'เพิ่มมุมมองวิเคราะห์ข้อมูลครบชุด พร้อมตัวช่วยค้นหาด่วนและระบบติดตามงานในเอกสาร',
    date: '2026-12-06',
    badge: {
      label: 'P1 · Workspace UX',
      color: 'secondary',
      variant: 'subtle',
    },
    highlights: [
      'รองรับ 5 มุมมองใน /app/[actionXmlId]: List, Kanban, Pivot, Graph และ Form พร้อมเชื่อมต่อ read_group API',
      'เพิ่ม Command Palette (Ctrl+K / Cmd+K) สำหรับค้นหาเมนู, Studio และสลับบริษัทอย่างรวดเร็ว',
      'เพิ่ม Chatter Activities (mail.activity / To-do) และการอัปโหลด/พรีวิวไฟล์แนบในหน้าเอกสาร รวมถึงชุด Playwright E2E smoke tests',
    ],
    to: '/app',
  },
  {
    id: 'v0.2.0',
    category: 'web',
    version: 'v0.2.0',
    title: 'W1–W7: Nuxt 4 Web App Shell, Studio Builder & Portal',
    description: 'วางโครงสร้างเว็บแอปพลิเคชันด้วย Nuxt 4 + Nuxt UI v4 พร้อมธีม Cobalt, หน้าแอดมิน และ Portal ภายนอก',
    date: '2026-12-06',
    badge: {
      label: 'Web Foundation',
      color: 'neutral',
      variant: 'outline',
    },
    highlights: [
      'สร้างหน้า SaaS Onboarding (/ , /pricing, /signup, /login, /mfa/enroll) และระบบจัดการสิทธิ์ (/admin/users, /admin/roles, /admin/billing)',
      'สร้าง No-Code Studio Builder (/studio/models, /studio/views) สำหรับออกแบบ Model, Field, View, Button และ Menu',
      'เพิ่มหน้า Payment Reconciliation (/app/reconciliation) และ Token-Scoped External Portal (/portal)',
    ],
    to: '/studio/models',
  },
  {
    id: 'v0.1.0',
    category: 'engine',
    version: 'v0.1.0',
    title: 'Engine Core, Accounting Invariants & Sales-to-Ledger Proof',
    description: 'ปิดช่องว่างสำคัญของ Metadata Engine และพิสูจน์ความถูกต้องทางบัญชีบน PGlite และ PostgreSQL 17',
    date: '2026-12-05',
    badge: {
      label: 'Engine & API',
      color: 'warning',
      variant: 'subtle',
    },
    highlights: [
      'ปิด GAP-ACT-1: รองรับ mail_template และ report server actions ผ่าน ir.button record',
      'รองรับการทำสำเนา record (copy()) ร่วมกับ writeGroups และแก้ไข date serialization ให้สอดคล้องทั้ง PGlite และ PostgreSQL',
      'ผ่านชุดทดสอบ Sales → Invoice → Ledger → Payment → Reconciliation บนฐานข้อมูลจริง',
    ],
  },
];

const filteredEntries = computed(() => {
  if (selectedCategory.value === 'all') return entries;
  return entries.filter((entry) => entry.category === selectedCategory.value);
});
</script>

<template>
  <UContainer class="py-10 sm:py-16">
    <div class="flex flex-col gap-12">
      <!-- Header aligned with changelog column -->
      <div class="mx-auto w-full max-w-2xl flex flex-col gap-4 border-b border-default pb-8">
        <div class="flex flex-wrap items-center gap-2">
          <UBadge label="UPDATES" color="primary" variant="subtle" size="sm" class="font-mono" />
          <UBadge label="v1.0.0" color="neutral" variant="outline" size="sm" class="font-mono" />
        </div>

        <div class="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div class="space-y-2">
            <h1 class="text-3xl sm:text-4xl font-bold tracking-tight">
              {{ t('updates.title') }}
            </h1>
            <p class="text-base text-muted">
              {{ t('updates.subtitle') }}
            </p>
          </div>

          <UButton
            :label="t('updates.readManual')"
            to="/docs"
            icon="i-lucide-book-open"
            color="neutral"
            variant="outline"
            size="sm"
            class="shrink-0 self-start sm:self-end"
          />
        </div>

        <!-- Category Filters -->
        <div class="flex flex-wrap items-center gap-1.5 pt-2">
          <UButton
            v-for="filter in categoryFilters"
            :key="filter.key"
            :label="filter.label"
            size="sm"
            :color="selectedCategory === filter.key ? 'primary' : 'neutral'"
            :variant="selectedCategory === filter.key ? 'solid' : 'ghost'"
            @click="selectedCategory = filter.key"
          />
        </div>
      </div>

      <!-- Changelog Timeline -->
      <UChangelogVersions>
        <UChangelogVersion
          v-for="entry in filteredEntries"
          :key="entry.id"
          :title="entry.title"
          :description="entry.description"
          :date="entry.date"
          :badge="entry.badge"
          :to="entry.to"
        >
          <template #body>
            <ul class="mt-4 space-y-2 text-sm text-muted list-disc ps-5">
              <li v-for="item in entry.highlights" :key="item" class="leading-relaxed">
                {{ item }}
              </li>
            </ul>
          </template>
        </UChangelogVersion>
      </UChangelogVersions>
    </div>
  </UContainer>
</template>
