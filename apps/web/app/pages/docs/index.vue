<script setup lang="ts">
definePageMeta({
  layout: 'default',
});

useSeoMeta({
  title: 'Docs & User Manual — SAMUD ERP',
  description: 'คู่มือการใช้งาน SAMUD ERP ตั้งแต่เริ่มต้นติดตั้ง Starter Pack การใช้งานประจำวัน ไปจนถึง No-Code Studio และ Self-Hosting',
});

interface ManualStep {
  title: string;
  detail: string;
  route?: string;
  routeLabel?: string;
}

interface ManualSection {
  id: string;
  category: string;
  badge: string;
  badgeColor: 'primary' | 'secondary' | 'info' | 'warning' | 'neutral';
  icon: string;
  title: string;
  summary: string;
  steps: ManualStep[];
  tips?: string[];
  commands?: { label: string; code: string }[];
}

const searchQuery = ref('');
const activeCategory = ref<string>('all');
const copiedCode = ref<string | null>(null);
const { t } = useI18n();

const categories = [
  { key: 'all', label: 'ทั้งหมด' },
  { key: 'start', label: 'เริ่มต้นใช้งาน' },
  { key: 'daily', label: 'ใช้งานประจำวัน' },
  { key: 'studio', label: 'Studio & AI' },
  { key: 'ops', label: 'ความปลอดภัย & Ops' },
];

const sections: ManualSection[] = [
  {
    id: 'quick-start',
    category: 'start',
    badge: 'Step 1',
    badgeColor: 'primary',
    icon: 'i-lucide-rocket',
    title: 'เริ่มต้นใช้งาน & ตั้งค่าบริษัท (Quick Start)',
    summary: 'สร้าง Workspace ใหม่ เลือก Starter Pack ภาษาไทย และตั้งค่าสิทธิ์ผู้ใช้งานให้พร้อมทำงานภายในไม่กี่นาที',
    steps: [
      {
        title: 'สร้าง Workspace หรือเข้าสู่ระบบ',
        detail: 'สมัครใช้งานที่หน้า Sign up โดยกำหนด Workspace Slug และอีเมลผู้ดูแลระบบ หรือเข้าสู่ระบบด้วย Workspace ที่มีอยู่แล้ว',
        route: '/signup',
        routeLabel: 'ไปหน้า Sign up',
      },
      {
        title: 'ตั้งค่าบริษัทและติดตั้ง Thai Starter Packs',
        detail: 'ไปที่ Company Setup & Starter Packs เพื่อตรวจสอบข้อมูลบริษัท และกดติดตั้งแพ็กเกจมาตรฐาน เช่น th_accounting, th_sales, th_crm, th_purchasing, th_inventory (ปลอดภัย กดซ้ำได้ไม่ทับข้อมูลที่แก้แล้ว)',
        route: '/admin/company',
        routeLabel: 'เปิด Company & Packs',
      },
      {
        title: 'เชิญทีมงานและกำหนดสิทธิ์ (Roles & Users)',
        detail: 'เชิญสมาชิกผ่าน Users & Invitations และกำหนดกลุ่มสิทธิ์ Read / Write / Create / Unlink ต่อ Model ในหน้า Roles & Access Control',
        route: '/admin/users',
        routeLabel: 'จัดการผู้ใช้',
      },
    ],
    tips: [
      'กด Ctrl+K (หรือ Cmd+K บน Mac) ได้จากทุกหน้าในระบบเพื่อค้นหาเมนู, เปิดหน้า Studio หรือสลับบริษัทอย่างรวดเร็ว',
    ],
  },
  {
    id: 'daily-views',
    category: 'daily',
    badge: 'Workspace',
    badgeColor: 'info',
    icon: 'i-lucide-layout-grid',
    title: 'การใช้งาน Workspace, มุมมองข้อมูล และ Command Palette',
    summary: 'ทำงานกับข้อมูลธุรกิจผ่าน 5 มุมมองมาตรฐาน (List, Kanban, Pivot, Graph, Form) พร้อมตัวกรองและการนำเข้า/ส่งออกข้อมูล',
    steps: [
      {
        title: 'เปิดเมนูงานจากแถบด้านซ้าย หรือ Quick Launch',
        detail: 'หน้า Studio Home จะรวมเมนูทั้งหมดไว้ใน Quick Launch ส่วนแถบด้านซ้ายจัดกลุ่มตามโมดูล เช่น CRM, Sales, Purchasing, Accounting, Inventory',
        route: '/app',
        routeLabel: 'เปิด Studio Home',
      },
      {
        title: 'สลับมุมมอง List / Kanban / Pivot / Graph',
        detail: 'ในหน้าข้อมูลแต่ละเมนู สามารถสลับมุมมองจาก Toolbar ด้านบนเพื่อดูแบบตาราง, บอร์ดสถานะ, ตารางสรุปยอด (Pivot) หรือกราฟได้ทันที',
      },
      {
        title: 'สร้าง แก้ไข และสั่ง Action บนเอกสาร (Form View)',
        detail: 'คลิกที่แถวข้อมูลเพื่อเปิด Form View ใช้ปุ่มสถานะด้านบน (เช่น Confirm, Post, Cancel) พร้อมดูประวัติการเปลี่ยนแปลงและ Chatter ด้านล่าง',
      },
    ],
  },
  {
    id: 'sales-to-ledger',
    category: 'daily',
    badge: 'Accounting & Sales',
    badgeColor: 'secondary',
    icon: 'i-lucide-receipt-text',
    title: 'ขั้นตอนขาย → ออกใบกำกับภาษี → รับชำระ → กระทบยอด',
    summary: 'โฟลว์หลักสำหรับธุรกิจไทย รองรับ VAT 7%, ใบลดหนี้/ใบเพิ่มหนี้ (CN/DN), ภาษีหัก ณ ที่จ่าย (WHT) และการกระทบยอดอัตโนมัติ',
    steps: [
      {
        title: '1. สร้างใบเสนอราคา / ใบสั่งขาย (Sales Order)',
        detail: 'เลือก Partner, เพิ่มรายการสินค้า ระบบจะคำนวณราคาตาม Pricelist, ภาษี VAT และยอดรวมให้อัตโนมัติ จากนั้นกด Confirm',
      },
      {
        title: '2. ออกใบแจ้งหนี้ / ใบกำกับภาษี (Invoice) และ Post ลงบัญชี',
        detail: 'สร้าง Invoice จากใบสั่งขาย ระบบตรวจสอบเลขประจำตัวผู้เสียภาษี (13 หลัก) และสาขา แล้วออกเลขเอกสาร INV แบบต่อเนื่องและลงบัญชีแยกประเภทให้อัตโนมัติ',
      },
      {
        title: '3. บันทึกรับชำระเงิน (Payment + WHT)',
        detail: 'บันทึกการรับเงินจากลูกค้า หากมีการหัก ณ ที่จ่าย สามารถระบุยอด WHT ได้ ระบบจะแยกบัญชีเงินฝาก, ภาษีหัก ณ ที่จ่าย และลูกหนี้ให้ครบ',
      },
      {
        title: '4. กระทบยอดรับชำระ (Payment Reconciliation)',
        detail: 'เปิดหน้า Payment Reconciliation เพื่อจับคู่ยอดรับชำระกับใบแจ้งหนี้ที่เปิดค้างอยู่ สถานะใบแจ้งหนี้จะอัปเดตเป็น Partial หรือ Paid ทันที',
        route: '/app/reconciliation',
        routeLabel: 'เปิดหน้า Reconciliation',
      },
    ],
    tips: [
      'ใช้ Customer Portal (/portal) เพื่อแชร์ลิงก์เอกสารแบบอ่านอย่างเดียวให้ลูกค้าตรวจสอบได้โดยไม่ต้องสร้างบัญชีผู้ใช้',
    ],
  },
  {
    id: 'chatter-portal',
    category: 'daily',
    badge: 'Collaboration',
    badgeColor: 'neutral',
    icon: 'i-lucide-message-square',
    title: 'Chatter, Activities (To-do) และไฟล์แนบ',
    summary: 'สื่อสารภายในเอกสาร ติดตามงานค้าง และแนบหลักฐานประกอบเอกสารในที่เดียว',
    steps: [
      {
        title: 'โพสต์โน้ตและติดตามงาน (Activities)',
        detail: 'ในหน้า Form View ด้านล่าง สามารถบันทึก Log Note, นัดหมาย To-do พร้อมกำหนดวันครบกำหนด และกด Mark Done เมื่องานเสร็จ',
      },
      {
        title: 'อัปโหลดและพรีวิวไฟล์แนบ',
        detail: 'แนบไฟล์ PDF หรือรูปภาพประกอบเอกสารได้โดยตรงจากส่วน Attachments ในหน้าเอกสาร',
      },
      {
        title: 'แชร์ลิงก์ให้ลูกค้าผ่าน Portal',
        detail: 'ผู้ดูแลระบบสามารถสร้าง Portal Link แบบอ่านอย่างเดียวพร้อมกำหนดวันหมดอายุได้ (สูงสุด 30 วัน)',
        route: '/portal',
        routeLabel: 'ดูหน้า Portal',
      },
    ],
  },
  {
    id: 'studio-copilot',
    category: 'studio',
    badge: 'No-Code + AI',
    badgeColor: 'primary',
    icon: 'i-lucide-sparkles',
    title: 'ออกแบบระบบด้วย Studio & AI Studio Copilot',
    summary: 'สร้างโมเดลข้อมูล ฟิลด์ ความสัมพันธ์ หน้าจอ และเมนูใหม่ได้โดยไม่ต้องเขียนโค้ด',
    steps: [
      {
        title: 'สั่งงานด้วยภาษาธรรมชาติผ่าน AI Studio Copilot',
        detail: 'พิมพ์คำอธิบายแอปหรือโมเดลที่ต้องการ (เช่น ระบบแจ้งซ่อมหรือใบเบิกวัสดุ) Copilot จะช่วยร่าง Model, Fields, List/Form Views และ Menu ให้ตรวจสอบก่อนบันทึก',
        route: '/studio/copilot',
        routeLabel: 'เปิด Studio Copilot',
      },
      {
        title: 'จัดการ Models & Fields ด้วยตัวเอง',
        detail: 'สร้าง Custom Model (ขึ้นต้นด้วย x_) เพิ่มฟิลด์ชนิดต่างๆ ตั้งค่า Required, Readonly, Unique, Formula/Compute และดูประวัติ Revision เพื่อย้อนกลับได้',
        route: '/studio/models',
        routeLabel: 'เปิด Studio Models',
      },
      {
        title: 'ปรับแต่ง Views, Buttons และ Menus',
        detail: 'จัดวางคอลัมน์ List/Form, สร้างปุ่มกดเรียก Server Action และจัดโครงสร้างเมนูเข้า Workspace',
        route: '/studio/views',
        routeLabel: 'เปิด Studio Views',
      },
      {
        title: 'ติดตั้งหรือ Export แพ็กเกจจาก Marketplace',
        detail: 'ดูรายการ Official Packs หรือ Export โครงสร้าง Studio ขององค์กรออกมาเป็น JSON Pack เพื่อนำไปใช้กับ Workspace อื่น',
        route: '/studio/marketplace',
        routeLabel: 'เปิด Marketplace',
      },
      {
        title: 'สร้างโมดูลและ Starter Pack ของคุณเอง (Developer Guide)',
        detail: 'เรียนรู้วิธีสร้างโมดูลทั้งแบบ No-Code Studio, Data-Only Starter Pack (apps/api/packs/*.json) และ TypeScript ModuleManifest (expressionHelpers, callableMethods, run_as, lifecycle, portal)',
        route: '/docs/build-module',
        routeLabel: 'อ่านคู่มือสร้างโมดูล',
      },
    ],
  },
  {
    id: 'security-ops',
    category: 'ops',
    badge: 'Admin & Ops',
    badgeColor: 'warning',
    icon: 'i-lucide-shield-check',
    title: 'ความปลอดภัย, Tenant Control Plane และ Self-Hosting',
    summary: 'ตั้งค่า 2FA/MFA, จัดการ API Keys, ควบคุม Tenant และคำสั่ง CLI สำหรับผู้ดูแลระบบ',
    steps: [
      {
        title: 'เปิดใช้งาน MFA และจัดการ API Keys',
        detail: 'เปลี่ยนรหัสผ่าน เปิดใช้งาน Two-Factor Authentication (TOTP) และสร้าง/เพิกถอน API Key สำหรับการเชื่อมต่อระบบอัตโนมัติ',
        route: '/settings/security',
        routeLabel: 'เปิด Security Settings',
      },
      {
        title: 'ควบคุม Tenant และแพ็กเกจ (Platform Admin)',
        detail: 'ผู้ดูแลระดับ Platform สามารถตรวจสอบการใช้งาน, เปลี่ยนสถานะ Active/Suspended ของแต่ละ Tenant และตรวจสอบ Billing ได้',
        route: '/platform/tenants',
        routeLabel: 'เปิด Tenant Control Plane',
      },
    ],
    commands: [
      {
        label: 'รันระบบพัฒนา (Web + API)',
        code: 'pnpm install --frozen-lockfile && pnpm dev',
      },
      {
        label: 'ตั้งรหัสผ่าน admin ครั้งแรกของ tenant',
        code: 'pnpm --filter @samud/api auth:provision dev admin',
      },
      {
        label: 'สำรองข้อมูล Tenant (PGlite / Postgres)',
        code: 'pnpm --filter @samud/api tenant:backup backup-offline dev /secure/samud-backup',
      },
      {
        label: 'ตรวจสอบ Typecheck และ Build ทั้ง Monorepo',
        code: 'pnpm typecheck && pnpm build',
      },
    ],
  },
];

const filteredSections = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return sections.filter((section) => {
    const matchesCategory = activeCategory.value === 'all' || section.category === activeCategory.value;
    if (!matchesCategory) return false;
    if (!q) return true;

    const haystack = [
      section.title,
      section.summary,
      section.badge,
      ...section.steps.map((s) => `${s.title} ${s.detail}`),
      ...(section.tips ?? []),
      ...(section.commands?.map((c) => `${c.label} ${c.code}`) ?? []),
    ]
      .join(' ')
      .toLowerCase();

    return haystack.includes(q);
  });
});

async function copyCommand(code: string) {
  if (typeof navigator === 'undefined' || !navigator.clipboard) return;
  try {
    await navigator.clipboard.writeText(code);
    copiedCode.value = code;
    setTimeout(() => {
      if (copiedCode.value === code) copiedCode.value = null;
    }, 2000);
  } catch {
    // ignore clipboard errors
  }
}
</script>

<template>
  <UContainer class="py-10 sm:py-14">
    <div class="flex flex-col gap-8">
      <!-- Hero / Header -->
      <div class="flex flex-col gap-4 border-b border-default pb-8">
        <div class="flex flex-wrap items-center gap-2">
          <UBadge label="USER MANUAL" color="primary" variant="subtle" size="sm" class="font-mono" />
          <UBadge label="Thai SME Ready" color="neutral" variant="outline" size="sm" />
        </div>

        <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
          <div class="max-w-2xl space-y-2">
            <h1 class="text-3xl sm:text-4xl font-bold tracking-tight">
              {{ t('docs.title') }}
            </h1>
            <p class="text-base text-muted">
              {{ t('docs.subtitle') }}
            </p>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <UButton
              :label="t('docs.openWorkspace')"
              to="/app"
              icon="i-lucide-layout-dashboard"
              color="primary"
            />
            <UButton
              label="Build a Module"
              to="/docs/build-module"
              icon="i-lucide-blocks"
              color="neutral"
              variant="outline"
            />
            <UButton
              :label="t('docs.createWorkspace')"
              to="/signup"
              icon="i-lucide-plus"
              color="neutral"
              variant="outline"
            />
          </div>
        </div>

        <!-- Search & Category Filter -->
        <div class="flex flex-col md:flex-row gap-3 pt-2">
          <UInput
            v-model="searchQuery"
            icon="i-lucide-search"
            :placeholder="t('docs.searchPlaceholder')"
            class="w-full md:max-w-md"
          >
            <template v-if="searchQuery" #trailing>
              <UButton
                icon="i-lucide-x"
                color="neutral"
                variant="link"
                size="xs"
                aria-label="Clear search"
                @click="searchQuery = ''"
              />
            </template>
          </UInput>

          <div class="flex flex-wrap items-center gap-1.5">
            <UButton
              v-for="cat in categories"
              :key="cat.key"
              :label="cat.label"
              size="sm"
              :color="activeCategory === cat.key ? 'primary' : 'neutral'"
              :variant="activeCategory === cat.key ? 'solid' : 'ghost'"
              @click="activeCategory = cat.key"
            />
          </div>
        </div>
      </div>

      <!-- Main Layout: Sidebar TOC + Content -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        <!-- Sticky TOC -->
        <aside class="lg:col-span-3 lg:sticky lg:top-20 space-y-4">
          <UCard>
            <template #header>
              <div class="flex items-center gap-2">
                <UIcon name="i-lucide-book-open" class="size-4 text-primary" />
                <span class="text-sm font-semibold">{{ t('docs.tocTitle') }}</span>
              </div>
            </template>

            <nav aria-label="Manual sections" class="flex flex-col gap-1">
              <a
                v-for="section in filteredSections"
                :key="section.id"
                :href="`#${section.id}`"
                class="flex items-center gap-2 px-2.5 py-1.5 rounded-md text-sm text-muted hover:text-default hover:bg-elevated transition-colors"
              >
                <UIcon :name="section.icon" class="size-4 shrink-0" />
                <span class="truncate">{{ section.title }}</span>
              </a>
            </nav>

            <template #footer>
              <div class="flex items-center justify-between text-xs text-muted">
                <span>{{ t('docs.quickSearchInApp') }}</span>
                <div class="flex items-center gap-1">
                  <UKbd value="Ctrl" />
                  <UKbd value="K" />
                </div>
              </div>
            </template>
          </UCard>
        </aside>

        <!-- Sections -->
        <div class="lg:col-span-9 space-y-6">
          <UEmpty
            v-if="filteredSections.length === 0"
            icon="i-lucide-search-x"
            :title="t('docs.emptyTitle')"
            :description="t('docs.emptyDesc')"
          >
            <template #actions>
              <UButton
                :label="t('docs.showAll')"
                color="primary"
                variant="outline"
                @click="searchQuery = ''; activeCategory = 'all'"
              />
            </template>
          </UEmpty>

          <UCard
            v-for="section in filteredSections"
            :id="section.id"
            :key="section.id"
            class="scroll-mt-20"
          >
            <template #header>
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div class="space-y-1">
                  <div class="flex items-center gap-2">
                    <UIcon :name="section.icon" class="size-5 text-primary" />
                    <UBadge :label="section.badge" :color="section.badgeColor" variant="subtle" size="xs" />
                  </div>
                  <h2 class="text-xl font-semibold tracking-tight">
                    {{ section.title }}
                  </h2>
                  <p class="text-sm text-muted">
                    {{ section.summary }}
                  </p>
                </div>
              </div>
            </template>

            <div class="space-y-5">
              <ol class="space-y-4">
                <li
                  v-for="(step, idx) in section.steps"
                  :key="step.title"
                  class="flex flex-col sm:flex-row sm:items-start justify-between gap-3 pb-4 border-b border-default/60 last:border-b-0 last:pb-0"
                >
                  <div class="flex items-start gap-3">
                    <span class="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary text-xs font-semibold font-mono">
                      {{ idx + 1 }}
                    </span>
                    <div class="space-y-1">
                      <h3 class="text-sm font-semibold">
                        {{ step.title }}
                      </h3>
                      <p class="text-sm text-muted leading-relaxed">
                        {{ step.detail }}
                      </p>
                    </div>
                  </div>

                  <UButton
                    v-if="step.route"
                    :label="step.routeLabel || 'เปิดหน้านี้'"
                    :to="step.route"
                    trailing-icon="i-lucide-arrow-right"
                    color="neutral"
                    variant="outline"
                    size="xs"
                    class="shrink-0 self-start"
                  />
                </li>
              </ol>

              <!-- Tips -->
              <UAlert
                v-for="tip in section.tips"
                :key="tip"
                color="info"
                variant="subtle"
                icon="i-lucide-lightbulb"
                :title="t('docs.tipTitle')"
                :description="tip"
              />

              <!-- CLI Commands -->
              <div v-if="section.commands?.length" class="space-y-3 pt-2">
                <h3 class="text-xs font-semibold uppercase tracking-wider text-muted">
                  {{ t('docs.cliTitle') }}
                </h3>
                <div class="grid grid-cols-1 gap-2.5">
                  <div
                    v-for="cmd in section.commands"
                    :key="cmd.code"
                    class="rounded-md border border-default bg-elevated/50 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                  >
                    <div class="space-y-1 min-w-0">
                      <p class="text-xs text-muted">{{ cmd.label }}</p>
                      <code class="block text-xs font-mono text-default break-all">{{ cmd.code }}</code>
                    </div>
                    <UButton
                      :label="copiedCode === cmd.code ? t('docs.copied') : t('docs.copy')"
                      :icon="copiedCode === cmd.code ? 'i-lucide-check' : 'i-lucide-copy'"
                      color="neutral"
                      variant="ghost"
                      size="xs"
                      class="shrink-0 self-start sm:self-center"
                      @click="copyCommand(cmd.code)"
                    />
                  </div>
                </div>
              </div>
            </div>
          </UCard>
        </div>
      </div>
    </div>
  </UContainer>
</template>
