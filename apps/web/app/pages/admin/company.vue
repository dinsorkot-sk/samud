<script setup lang="ts">
import type { FormError, InputDateProps, TableColumn } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin', 'company-context'],
});

useSeoMeta({
  title: 'Company Setup & Starter Packs — SAMUD ERP',
});

interface PackSummary {
  name: string;
  version: string;
  title: string;
  description: string;
  modules: string[];
  params: Record<string, unknown>;
}

interface PackApplyResult {
  pack: string;
  version: string;
  created: {
    models: number;
    fields: number;
    records: number;
    menus: number;
    views: number;
  };
  updated: number;
  unchanged: number;
}

const api = useApi();
const auth = useAuthStore();
const toast = useToast();
const { formatDate, formatTaxId } = useFormatters();
const { t } = useI18n();

const loadingCompany = ref(false);
const savingCompany = ref(false);
const companyError = ref<string | null>(null);
const companySaveError = ref<string | null>(null);

// Detected optional fields on res.company
const vatFieldName = ref<string | null>(null);
const softLockFieldName = ref<string | null>(null);
const hardLockFieldName = ref<string | null>(null);

// default screen language of the company (its partner's lang); users can still switch for themselves
const companyPartnerId = ref<number | null>(null);
const LANG_OPTIONS = [
  { label: 'ไทย (TH)', value: 'th_TH' },
  { label: 'English (EN)', value: 'en_US' },
];

// time zone of the company: decides the date of new documents; users can still have their own
const TIME_ZONES = [...new Set(['Asia/Bangkok', 'UTC', ...Intl.supportedValuesOf('timeZone')])];

const companyForm = reactive({
  name: '',
  lang: 'en_US',
  tz: 'UTC',
  vat: '',
  softLockCurrent: '',
  hardLockCurrent: '',
});

const softLockDateModel = shallowRef<InputDateProps['modelValue']>(undefined);
const hardLockDateModel = shallowRef<InputDateProps['modelValue']>(undefined);

// Starter Packs
const packs = ref<PackSummary[]>([]);
const loadingPacks = ref(false);
const packsError = ref<string | null>(null);

const applyModalOpen = ref(false);
const selectedPack = ref<PackSummary | null>(null);
const applyingPack = ref(false);
const applyProgress = ref<number | undefined>(undefined);
const applyError = ref<string | null>(null);
const lastApplyResult = ref<PackApplyResult | null>(null);

const packColumns: TableColumn<PackSummary>[] = [
  { accessorKey: 'name', header: 'Pack' },
  { accessorKey: 'description', header: 'Description' },
  { accessorKey: 'version', header: 'Version' },
  { id: 'actions', header: () => null },
];

const activeCompanyId = computed(() => auth.activeCompany.value);

function pickExistingField(fields: Record<string, unknown>, candidates: string[]): string | null {
  for (const name of candidates) {
    if (Object.hasOwn(fields, name)) {
      return name;
    }
  }
  return null;
}

function dateValueToIso(val: InputDateProps['modelValue']): string | null {
  if (!val || typeof val !== 'object') return null;
  if ('year' in val && 'month' in val && 'day' in val) {
    const y = String(val.year).padStart(4, '0');
    const m = String(val.month).padStart(2, '0');
    const d = String(val.day).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return null;
}

async function loadCompany() {
  const cid = activeCompanyId.value;
  if (!cid) return;

  loadingCompany.value = true;
  companyError.value = null;
  companySaveError.value = null;
  try {
    const fieldsRes = await api.post<{ fields: Record<string, unknown> }>('/model/res.company/fields_get', {});
    const available = fieldsRes.fields ?? {};

    vatFieldName.value = pickExistingField(available, ['x_vat', 'vat']);
    softLockFieldName.value = pickExistingField(available, ['x_soft_lock_date', 'soft_lock_date']);
    hardLockFieldName.value = pickExistingField(available, ['x_hard_lock_date', 'hard_lock_date']);

    const readFields = ['id', 'name', 'partner_id'];
    if (vatFieldName.value) readFields.push(vatFieldName.value);
    if (softLockFieldName.value) readFields.push(softLockFieldName.value);
    if (hardLockFieldName.value) readFields.push(hardLockFieldName.value);

    const readRes = await api.post<{ records: Record<string, unknown>[] }>('/model/res.company/read', {
      ids: [cid],
      fields: readFields,
    });
    const record = readRes.records?.[0];
    if (record) {
      companyForm.name = typeof record.name === 'string' ? record.name : '';
      const partner = record.partner_id;
      companyPartnerId.value = Array.isArray(partner) ? Number(partner[0]) : typeof partner === 'number' ? partner : null;
      if (companyPartnerId.value) {
        const partnerRes = await api.post<{ records: Record<string, unknown>[] }>('/model/res.partner/read', {
          ids: [companyPartnerId.value], fields: ['lang', 'tz'],
        });
        const lang = partnerRes.records?.[0]?.lang;
        companyForm.lang = typeof lang === 'string' && lang ? lang : 'en_US';
        const tz = partnerRes.records?.[0]?.tz;
        companyForm.tz = typeof tz === 'string' && tz ? tz : 'UTC';
      }
      companyForm.vat = vatFieldName.value && typeof record[vatFieldName.value] === 'string'
        ? String(record[vatFieldName.value])
        : '';
      companyForm.softLockCurrent = softLockFieldName.value && typeof record[softLockFieldName.value] === 'string'
        ? String(record[softLockFieldName.value])
        : '';
      companyForm.hardLockCurrent = hardLockFieldName.value && typeof record[hardLockFieldName.value] === 'string'
        ? String(record[hardLockFieldName.value])
        : '';
    }
  } catch (err: unknown) {
    companyError.value = err instanceof ApiError
      ? err.message
      : 'Unable to load active company details.';
  } finally {
    loadingCompany.value = false;
  }
}

async function loadPacks() {
  loadingPacks.value = true;
  packsError.value = null;
  try {
    const res = await api.get<{ packs: PackSummary[] }>('/packs');
    packs.value = res.packs ?? [];
  } catch (err: unknown) {
    packsError.value = err instanceof ApiError
      ? err.message
      : 'Unable to load starter packs.';
  } finally {
    loadingPacks.value = false;
  }
}

watch(activeCompanyId, () => {
  void loadCompany();
});

onMounted(() => {
  void Promise.all([loadCompany(), loadPacks()]);
});

function validateCompanyForm(): FormError[] {
  const errors: FormError[] = [];
  if (!companyForm.name.trim()) {
    errors.push({ name: 'name', message: 'Company name is required.' });
  }
  return errors;
}

async function onSaveCompany() {
  const cid = activeCompanyId.value;
  if (!cid) return;

  companySaveError.value = null;
  savingCompany.value = true;
  try {
    const values: Record<string, unknown> = {
      name: companyForm.name.trim(),
    };
    if (vatFieldName.value) {
      values[vatFieldName.value] = companyForm.vat.trim() || false;
    }
    const softIso = dateValueToIso(softLockDateModel.value);
    if (softLockFieldName.value && softIso) {
      values[softLockFieldName.value] = softIso;
    }
    const hardIso = dateValueToIso(hardLockDateModel.value);
    if (hardLockFieldName.value && hardIso) {
      values[hardLockFieldName.value] = hardIso;
    }

    await api.post('/model/res.company/write', {
      ids: [cid],
      values,
    });
    if (companyPartnerId.value) {
      // languages other than en_US ship inactive: activate the chosen one first
      const langs = await api.post<{ records: Array<{ id: number; active: boolean }> }>('/model/res.lang/search_read', {
        domain: [['code', '=', companyForm.lang], ['active', 'in', [true, false]]], fields: ['id', 'active'], limit: 1,
      });
      const lang = langs.records?.[0];
      if (lang && !lang.active) await api.post('/model/res.lang/call/action_activate', { ids: [lang.id] });
      await api.post('/model/res.partner/write', { ids: [companyPartnerId.value], values: { lang: companyForm.lang, tz: companyForm.tz } });
    }

    toast.add({
      title: 'Company saved',
      description: `Updated ${companyForm.name.trim()}.`,
      color: 'success',
      icon: 'i-lucide-check-circle',
    });
    await loadCompany();
  } catch (err: unknown) {
    companySaveError.value = err instanceof ApiError
      ? err.message
      : 'Unable to save company settings. Your changes have been preserved.';
  } finally {
    savingCompany.value = false;
  }
}

function promptApplyPack(pack: PackSummary) {
  selectedPack.value = pack;
  applyError.value = null;
  applyProgress.value = undefined;
  applyModalOpen.value = true;
}

async function confirmApplyPack() {
  if (!selectedPack.value) return;

  applyingPack.value = true;
  applyError.value = null;
  applyProgress.value = 30;
  try {
    const params: Record<string, number> = {};
    if (
      activeCompanyId.value
      && selectedPack.value.params
      && Object.hasOwn(selectedPack.value.params, 'company')
    ) {
      params.company = activeCompanyId.value;
    }

    applyProgress.value = 65;
    const result = await api.post<PackApplyResult>(
      `/packs/${encodeURIComponent(selectedPack.value.name)}/apply`,
      { params },
    );
    applyProgress.value = 100;
    lastApplyResult.value = result;

    toast.add({
      title: `Starter pack "${result.pack}" applied`,
      description: `${result.created.records} records created, ${result.updated} updated, ${result.unchanged} unchanged.`,
      color: 'success',
      icon: 'i-lucide-package-check',
    });
    applyModalOpen.value = false;
    await Promise.all([loadCompany(), auth.fetchMenus().catch(() => [])]);
  } catch (err: unknown) {
    applyProgress.value = undefined;
    applyError.value = err instanceof ApiError
      ? err.message
      : 'Unable to apply starter pack.';
  } finally {
    applyingPack.value = false;
  }
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold tracking-tight">Company Setup & Starter Packs</h1>
      <div class="flex items-center gap-2">
        <UButton
          label="Refresh"
          icon="i-lucide-refresh-cw"
          color="neutral"
          variant="ghost"
          :loading="loadingCompany || loadingPacks"
          @click="loadCompany(); loadPacks()"
        />
      </div>
    </div>
        <UAlert
          v-if="companyError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          title="Unable to load company"
          :description="companyError"
        >
          <template #actions>
            <UButton
              label="Retry"
              color="error"
              variant="outline"
              size="xs"
              @click="loadCompany()"
            />
          </template>
        </UAlert>

        <!-- Company Setup Form -->
        <UCard>
          <template #header>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 class="text-base font-semibold">Active Company</h2>
                <p class="text-xs text-muted mt-0.5">
                  Configure legal name, tax registration, and accounting lock dates.
                </p>
              </div>
              <UBadge
                v-if="activeCompanyId !== null"
                :label="`Company #${activeCompanyId}`"
                color="neutral"
                variant="subtle"
              />
            </div>
          </template>

          <UForm
            :state="companyForm"
            :validate="validateCompanyForm"
            class="space-y-4"
            @submit="onSaveCompany"
          >
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <UFormField name="name" label="Company Name" required>
                <UInput
                  v-model="companyForm.name"
                  placeholder="Acme Thailand Co., Ltd."
                  :disabled="loadingCompany"
                  class="w-full"
                />
              </UFormField>

              <UFormField
                name="lang"
                :label="t('company.defaultLanguage')"
                :hint="t('company.defaultLanguageHint')"
              >
                <USelect
                  v-model="companyForm.lang"
                  :items="LANG_OPTIONS"
                  value-key="value"
                  label-key="label"
                  :disabled="loadingCompany || !companyPartnerId"
                  class="w-full"
                />
              </UFormField>

              <UFormField
                name="tz"
                :label="t('company.timeZone')"
                :hint="t('company.timeZoneHint')"
              >
                <USelectMenu
                  v-model="companyForm.tz"
                  :items="TIME_ZONES"
                  :disabled="loadingCompany || !companyPartnerId"
                  class="w-full"
                />
              </UFormField>

              <UFormField
                v-if="vatFieldName"
                name="vat"
                label="Tax ID (13 digits)"
                :hint="companyForm.vat ? formatTaxId(companyForm.vat) : undefined"
              >
                <UInput
                  v-model="companyForm.vat"
                  placeholder="0105551234567"
                  :disabled="loadingCompany"
                  class="w-full font-mono"
                />
              </UFormField>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <UFormField
                label="Soft Lock Date"
                :hint="
                  softLockFieldName
                    ? (companyForm.softLockCurrent ? `Current: ${formatDate(companyForm.softLockCurrent)}` : 'No soft lock date set')
                    : 'Available after accounting pack setup'
                "
              >
                <UInputDate
                  v-model="softLockDateModel"
                  :disabled="loadingCompany || !softLockFieldName"
                  class="w-full"
                />
              </UFormField>

              <UFormField
                label="Hard Lock Date"
                :hint="
                  hardLockFieldName
                    ? (companyForm.hardLockCurrent ? `Current: ${formatDate(companyForm.hardLockCurrent)}` : 'No hard lock date set')
                    : 'Available after accounting pack setup'
                "
              >
                <UInputDate
                  v-model="hardLockDateModel"
                  :disabled="loadingCompany || !hardLockFieldName"
                  class="w-full"
                />
              </UFormField>
            </div>

            <UAlert
              v-if="companySaveError"
              color="error"
              variant="subtle"
              icon="i-lucide-alert-circle"
              title="Unable to save company"
              :description="companySaveError"
            />

            <div class="flex justify-end">
              <UButton
                type="submit"
                label="Save Company"
                icon="i-lucide-save"
                :loading="savingCompany"
                :disabled="loadingCompany || activeCompanyId === null"
              />
            </div>
          </UForm>
        </UCard>

        <!-- Last Apply Result -->
        <UAlert
          v-if="lastApplyResult"
          color="success"
          variant="subtle"
          icon="i-lucide-package-check"
          :title="`Applied ${lastApplyResult.pack} (v${lastApplyResult.version})`"
          :description="`Created: ${lastApplyResult.created.models} models, ${lastApplyResult.created.fields} fields, ${lastApplyResult.created.records} records, ${lastApplyResult.created.menus} menus, ${lastApplyResult.created.views} views. Updated: ${lastApplyResult.updated}, Unchanged: ${lastApplyResult.unchanged}.`"
        />

        <!-- Starter Packs -->
        <UCard>
          <template #header>
            <div>
              <h2 class="text-base font-semibold">Starter Packs</h2>
              <p class="text-xs text-muted mt-0.5">
                Install or re-apply idempotent business templates for models, views, menus, and chart of accounts.
              </p>
            </div>
          </template>

          <UAlert
            v-if="packsError"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-circle"
            title="Unable to load starter packs"
            :description="packsError"
          />

          <UEmpty
            v-else-if="!loadingPacks && packs.length === 0"
            icon="i-lucide-package"
            title="No starter packs available"
            description="Built-in starter packs will appear here when configured on the API server."
          />

          <template v-else>
            <div class="hidden sm:block">
              <UTable :data="packs" :columns="packColumns" :loading="loadingPacks">
                <template #name-cell="{ row }">
                  <div>
                    <p class="font-medium text-sm">{{ row.original.title || row.original.name }}</p>
                    <p class="font-mono text-xs text-muted">{{ row.original.name }}</p>
                  </div>
                </template>
                <template #version-cell="{ row }">
                  <UBadge :label="`v${row.original.version}`" color="neutral" variant="subtle" />
                </template>
                <template #actions-cell="{ row }">
                  <div class="flex justify-end">
                    <UButton
                      label="Apply Pack"
                      icon="i-lucide-download"
                      size="xs"
                      color="primary"
                      variant="outline"
                      @click="promptApplyPack(row.original)"
                    />
                  </div>
                </template>
              </UTable>
            </div>

            <div class="flex flex-col gap-3 sm:hidden">
              <UCard v-for="pack in packs" :key="pack.name">
                <div class="flex items-start justify-between gap-2">
                  <div>
                    <p class="font-medium text-sm">{{ pack.title || pack.name }}</p>
                    <p class="font-mono text-xs text-muted">{{ pack.name }}</p>
                  </div>
                  <UBadge :label="`v${pack.version}`" color="neutral" variant="subtle" />
                </div>
                <p class="text-xs text-muted mt-2">{{ pack.description }}</p>
                <div class="mt-3">
                  <UButton
                    label="Apply Pack"
                    icon="i-lucide-download"
                    size="xs"
                    color="primary"
                    variant="outline"
                    block
                    @click="promptApplyPack(pack)"
                  />
                </div>
              </UCard>
            </div>
          </template>
        </UCard>
  </div>

  <!-- Apply Pack Confirmation Modal -->
  <UModal
    v-model:open="applyModalOpen"
    :title="selectedPack ? `Apply Starter Pack: ${selectedPack.title || selectedPack.name}` : 'Apply Starter Pack'"
    description="Starter packs are idempotent and safe to re-apply without overwriting customized records."
  >
    <template #body>
      <div v-if="selectedPack" class="space-y-4">
        <div class="text-sm space-y-1">
          <p><span class="font-medium">Pack:</span> <span class="font-mono">{{ selectedPack.name }}</span> (v{{ selectedPack.version }})</p>
          <p class="text-muted">{{ selectedPack.description }}</p>
        </div>

        <div v-if="applyingPack" class="space-y-2">
          <p class="text-xs text-muted">Applying starter pack to workspace...</p>
          <UProgress v-model="applyProgress" :max="100" aria-label="Pack installation progress" />
        </div>

        <UAlert
          v-if="applyError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-circle"
          title="Pack application failed"
          :description="applyError"
        />
      </div>
    </template>

    <template #footer>
      <div class="flex justify-end gap-2 w-full">
        <UButton
          label="Cancel"
          color="neutral"
          variant="ghost"
          :disabled="applyingPack"
          @click="applyModalOpen = false"
        />
        <UButton
          label="Confirm & Apply"
          color="primary"
          :loading="applyingPack"
          @click="confirmApplyPack"
        />
      </div>
    </template>
  </UModal>
</template>
