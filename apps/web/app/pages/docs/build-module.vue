<script setup lang="ts">
definePageMeta({
  layout: 'default',
});

useSeoMeta({
  title: 'Build Your Own Module — SAMUD ERP Docs',
  description: 'Developer and pack author guide for building modules in SAMUD ERP using No-Code Studio, Data-Only Starter Packs, and ModuleManifest.',
});

const copiedCode = ref<string | null>(null);

interface GuideCard {
  id: string;
  badge: string;
  badgeColor: 'primary' | 'secondary' | 'info' | 'warning' | 'neutral';
  icon: string;
  title: string;
  summary: string;
  points: { label: string; detail: string }[];
  snippetLabel?: string;
  snippet?: string;
}

const sections: GuideCard[] = [
  {
    id: 'approaches',
    badge: 'Architecture',
    badgeColor: 'primary',
    icon: 'i-lucide-layers',
    title: '1. Choose Your Extension Approach',
    summary: 'SAMUD separates generic engine primitives (packages/engine) from business workflows. Pick the lightest layer that fits.',
    points: [
      { label: 'No-Code Studio', detail: 'Create custom x_* models, typed fields, NX-Expr formulas, views, and menus directly in /studio/models, /studio/views, or /studio/copilot.' },
      { label: 'Data-Only Starter Pack', detail: 'Ship versioned JSON packs in apps/api/packs/<name>.json with schemas, roles, record rules, lifecycles, automations, views, and menus.' },
      { label: 'TypeScript Engine Module', detail: 'Define a ModuleManifest in packages/engine/src/<module>/manifest.ts only for generic platform capabilities, expressionHelpers, and callableMethods.' },
    ],
    snippetLabel: 'Verify the engine concept boundary (no business logic in packages/engine)',
    snippet: 'pnpm check:concept',
  },
  {
    id: 'studio',
    badge: 'No-Code',
    badgeColor: 'info',
    icon: 'i-lucide-sparkles',
    title: '2. No-Code Studio Modules',
    summary: 'Settings administrators can prototype and publish custom modules without deploying code.',
    points: [
      { label: 'Models & Fields (/studio/models)', detail: 'Custom models must match /^x_[a-z0-9_]+$/. Supports char, text, integer, float, monetary, boolean, date, datetime, selection, json, many2one, one2many, many2many, and reference.' },
      { label: 'Expose in App (POST /api/studio/menu)', detail: 'Studio models start Settings-only (base.group_system). Create a menu/window action and grant ir.model.access in /admin/roles so users can open it in /app.' },
      { label: 'Views & AI Copilot', detail: 'Customize list, form, kanban, pivot, graph, or calendar views in /studio/views, or draft models from natural language in /studio/copilot.' },
    ],
  },
  {
    id: 'pack-manifest',
    badge: 'Starter Packs',
    badgeColor: 'secondary',
    icon: 'i-lucide-package',
    title: '3. Starter Pack Manifest, Versions & Prerequisites',
    summary: 'Packs live in apps/api/packs/<name-with-hyphens>.json and are applied idempotently via POST /api/packs/:name/apply.',
    points: [
      { label: 'version & freshFrom', detail: 'Recorded tenant-wide in ir.config_parameter as pack.<name>.version. Downgrades are refused; freshFrom blocks in-place upgrades from older/unversioned installs.' },
      { label: 'requires.packs & requires.currency', detail: 'Declare prerequisite packs (string or { name, minVersion }) and required company currency before any step runs.' },
      { label: 'Special Values', detail: 'Use $ref (external ID), $param (apply parameter), $search (single-record lookup), $jsonText (JSON string), and $concat inside values or target.' },
    ],
    snippetLabel: 'Example pack header (apps/api/packs/my-sales.json)',
    snippet: `{
  "name": "my_sales",
  "version": "1.0.0",
  "freshFrom": "1.0.0",
  "title": "My Sales",
  "description": "Custom orders and approval workflow",
  "modules": ["base"],
  "requires": { "currency": "THB", "packs": [{ "name": "my_product", "minVersion": "1.0.0" }] },
  "params": { "company": { "model": "res.company", "label": "Target Company" } },
  "steps": []
}`,
  },
  {
    id: 'pack-steps',
    badge: 'Schema & UI',
    badgeColor: 'neutral',
    icon: 'i-lucide-database',
    title: '4. Schema Steps, Field Security & Views',
    summary: 'Contiguous schema steps (model, field, recName, activeField, fieldGroups, expressions) execute in one MetadataStore.batch() transaction.',
    points: [
      { label: 'activeField', detail: 'Opts a custom model into archiving. Must follow the field step; the field must be a stored boolean with default: true, writable, and without writeGroups.' },
      { label: 'fieldGroups & lockAfterCreate', detail: 'Restrict field visibility with fieldGroups. Use lockAfterCreate: true on stored scalar/many2one fields to prevent post-create edits.' },
      { label: 'expressions', detail: 'Declare NX-Expr onchange and constraints hooks. Merged by key so Studio or other packs keep their own hooks.' },
      { label: 'menu & view', detail: 'Create menus/actions (viewTypes, domain, context with defaults/lang/nx_*) and views (arch tree or inherit.patches).' },
    ],
  },
  {
    id: 'security-automation',
    badge: 'Workflow & Security',
    badgeColor: 'warning',
    icon: 'i-lucide-shield-check',
    title: '5. Lifecycle, Automations (run_as) & Portal',
    summary: 'Model state machines, scoped automation elevation, and external customer portal links without engine code.',
    points: [
      { label: 'ir.lifecycle & ir.transition', detail: 'Define state_field, locks, allowed transitions, role groups, and NX-Expr checks. Bind to ir.button with optional lock_records: true.' },
      { label: 'ir.automation & run_as: "system"', detail: 'Defaults to "caller". "system" requires a non-empty elevated_models allowlist, skips ACL/writeGroups/lockAfterCreate on those models only, refuses protected models (ir.*, res.*), and logs an automation_elevated audit row. Use automation_only: true on internal server actions.' },
      { label: 'Customer Portal (/portal)', detail: 'Issue scoped nxp1.<tenant>.<secret> tokens via POST /api/portal/links (1–30 days, up to 25 readable fields, optional writableFields and actionKey) for /api/portal/read and /api/portal/act.' },
    ],
  },
  {
    id: 'engine-module',
    badge: 'TypeScript SDK',
    badgeColor: 'primary',
    icon: 'i-lucide-code-2',
    title: '6. TypeScript ModuleManifest, expressionHelpers & callableMethods',
    summary: 'For generic engine modules registered in ModuleCatalog (packages/engine/src/modules/catalog.ts).',
    points: [
      { label: 'ModuleCatalog Rules', detail: 'Modules may only extend, delegate, or link to models defined by themselves or transitive depends.' },
      { label: 'expressionHelpers', detail: 'Contribute sync (optionally pure: true for stored computes) or async resolve (optionally sideEffects: true) NX-Expr helpers. Gated at runtime so they only run when the owning module is installed and requires models exist.' },
      { label: 'callableMethods', detail: 'Expose { model, method } pairs to call_method server actions, with single-module ownership and installed-module gating.' },
    ],
    snippetLabel: 'Example ModuleManifest with expressionHelpers & callableMethods',
    snippet: `export const myModule: ModuleManifest = {
  name: 'my_feature',
  version: '1.0.0',
  depends: ['base'],
  expressionHelpers: {
    double_val: { pure: true, sync: (n) => Number(n) * 2, requires: ['res.partner'] },
  },
  callableMethods: [
    { model: 'my.model', method: 'recompute' },
  ],
};`,
  },
];

async function copyCode(code: string) {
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
      <!-- Header -->
      <div class="flex flex-col gap-4 border-b border-default pb-8">
        <div class="flex flex-wrap items-center gap-2">
          <UBadge label="DEVELOPER GUIDE" color="primary" variant="subtle" size="sm" class="font-mono" />
          <UBadge label="Studio · Starter Packs · ModuleManifest" color="neutral" variant="outline" size="sm" />
        </div>

        <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
          <div class="max-w-3xl space-y-2">
            <h1 class="text-3xl sm:text-4xl font-bold tracking-tight">
              Build Your Own Module
            </h1>
            <p class="text-base text-muted">
              End-to-end guide for extending SAMUD ERP with No-Code Studio, Data-Only Starter Packs, and TypeScript Engine Modules (`manifest`, `expressionHelpers`, `callableMethods`, `run_as`, `lifecycle`, and `portal`).
            </p>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <UButton
              label="Back to User Manual"
              to="/docs"
              icon="i-lucide-arrow-left"
              color="neutral"
              variant="outline"
            />
            <UButton
              label="Open Studio Models"
              to="/studio/models"
              icon="i-lucide-boxes"
              color="primary"
            />
          </div>
        </div>
      </div>

      <!-- Guide Sections -->
      <div class="grid grid-cols-1 gap-6">
        <UCard
          v-for="section in sections"
          :id="section.id"
          :key="section.id"
          class="scroll-mt-20"
        >
          <template #header>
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
          </template>

          <div class="space-y-4">
            <ul class="space-y-3">
              <li
                v-for="point in section.points"
                :key="point.label"
                class="flex flex-col gap-0.5 pb-3 border-b border-default/60 last:border-b-0 last:pb-0"
              >
                <span class="text-sm font-semibold">{{ point.label }}</span>
                <span class="text-sm text-muted leading-relaxed">{{ point.detail }}</span>
              </li>
            </ul>

            <div
              v-if="section.snippet"
              class="rounded-md border border-default bg-elevated/50 p-3 space-y-2"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-medium text-muted">{{ section.snippetLabel }}</span>
                <UButton
                  :label="copiedCode === section.snippet ? 'Copied' : 'Copy'"
                  :icon="copiedCode === section.snippet ? 'i-lucide-check' : 'i-lucide-copy'"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  @click="copyCode(section.snippet)"
                />
              </div>
              <pre class="text-xs font-mono text-default overflow-x-auto whitespace-pre-wrap break-words">{{ section.snippet }}</pre>
            </div>
          </div>
        </UCard>
      </div>
    </div>
  </UContainer>
</template>
