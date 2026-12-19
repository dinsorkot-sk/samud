<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import type { MenuNode } from '~/composables/useAuthStore';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'company-context'],
});

useSeoMeta({
  title: 'Studio Home — Nexa ERP',
});

interface StudioModelsResponse {
  models: Array<{
    name: string;
    description?: string;
  }>;
}

interface FlatMenuRow {
  xmlId: string;
  name: string;
  group: string | null;
  app: string;
  action: string;
  sequence: number;
}

const api = useApi();
const auth = useAuthStore();
const { t, locale } = useI18n();
const { devMode, visibleMenus } = useDevMode();
const { menuLabel } = useMenuLabel();
const th = computed(() => locale.value === 'th');

// Quick Launch: search, tabs (all / pinned / one per top-level app) and pins remembered per browser.
const search = ref('');
const activeTab = ref<string>('all');
const pinned = useCookie<string[]>('nexa_quick_launch_pins', { default: () => [], sameSite: 'lax', maxAge: 60 * 60 * 24 * 365 });
const isPinned = (xmlId: string) => pinned.value.includes(xmlId);
function togglePin(xmlId: string): void {
  pinned.value = isPinned(xmlId) ? pinned.value.filter((id) => id !== xmlId) : [...pinned.value, xmlId];
}
const companyNames = useState<Record<number, string>>('nexa_company_names', () => ({}));
const activeCompanyName = computed(() => {
  const id = auth.activeCompany.value;
  return id === null ? '' : companyNames.value[id] || t('appShell.companyFallback', { id });
});

const {
  data: modelsData,
  pending: modelsPending,
  error: modelsError,
  refresh: refreshModels,
} = await useAsyncData<StudioModelsResponse>(
  'studio-home-models',
  async () => {
    if (!auth.isAdmin.value) {
      return { models: [] };
    }
    return await api.get<StudioModelsResponse>('/studio/models');
  },
  { watch: [() => auth.isAdmin.value] },
);

const menusPending = ref(false);
const menusError = ref<string | null>(null);

function flattenMenus(nodes: MenuNode[], parentPath: string[] = []): FlatMenuRow[] {
  const rows: FlatMenuRow[] = [];
  const sorted = [...nodes].sort((a, b) => a.sequence - b.sequence);
  for (const node of sorted) {
    if (node.action) {
      rows.push({
        xmlId: node.xmlId,
        name: menuLabel(node.name),
        group: parentPath.length > 0 ? parentPath.join(' / ') : null,
        app: parentPath[0] ?? menuLabel(node.name),
        action: node.action,
        sequence: node.sequence,
      });
    }
    if (node.children.length > 0) {
      rows.push(...flattenMenus(node.children, [...parentPath, menuLabel(node.name)]));
    }
  }
  return rows;
}

// Role home: people whose role has a home screen (ir: res.groups.home_action) land on their work queue once per
// session; administrators keep this page and get a shortcut instead.
const homeAction = computed(() => auth.me.value?.homeAction ?? null);
const homeRedirected = useState<boolean>('nexa_home_redirected', () => false);
if (import.meta.client) {
  watch(
    () => [homeAction.value, auth.isAdmin.value] as const,
    ([action, admin]) => {
      if (!action || admin || homeRedirected.value) return;
      homeRedirected.value = true;
      void navigateTo(`/app/${action}`, { replace: true });
    },
    { immediate: true },
  );
}

const flatMenus = computed<FlatMenuRow[]>(() => flattenMenus(visibleMenus(auth.menus.value)));
const tabs = computed(() => {
  const apps = [...new Set(flatMenus.value.map((r) => r.app))];
  return [
    { value: 'all', label: th.value ? 'ทั้งหมด' : 'All' },
    { value: 'pinned', label: `★ ${th.value ? 'ปักหมุด' : 'Pinned'} (${pinned.value.length})` },
    ...apps.map((a) => ({ value: `app:${a}`, label: a })),
  ];
});
const visibleRows = computed<FlatMenuRow[]>(() => {
  const q = search.value.trim().toLowerCase();
  let rows = flatMenus.value;
  if (activeTab.value === 'pinned') rows = rows.filter((r) => isPinned(r.xmlId));
  else if (activeTab.value.startsWith('app:')) rows = rows.filter((r) => r.app === activeTab.value.slice(4));
  if (q) rows = rows.filter((r) => `${r.name} ${r.group ?? ''} ${r.action}`.toLowerCase().includes(q));
  // pinned first, then menu order
  return [...rows].sort((a, b) => Number(isPinned(b.xmlId)) - Number(isPinned(a.xmlId)));
});
const modelsCount = computed(() => modelsData.value?.models.length ?? 0);
const pending = computed(() => menusPending.value || (auth.isAdmin.value && modelsPending.value));

const fetchError = computed(() => {
  if (menusError.value) return menusError.value;
  if (auth.isAdmin.value && modelsError.value) {
    return modelsError.value instanceof Error
      ? modelsError.value.message
      : 'Unable to load Studio models.';
  }
  return null;
});

// Action XML ids are technical: shown only in Developer Mode (otherwise as a tooltip on the name).
const columns = computed<TableColumn<FlatMenuRow>[]>(() => [
  { id: 'pin', header: () => null, meta: { class: { th: 'w-10', td: 'w-10' } } },
  { accessorKey: 'name', header: t('workspaceHome.colName') },
  ...(devMode.value ? [{ accessorKey: 'action', header: t('workspaceHome.colActionXmlId') } as TableColumn<FlatMenuRow>] : []),
  { id: 'open', header: () => null },
]);

/** The whole row opens the menu (the arrow stays as a visual cue and keyboard target). */
function openRow(_e: Event, row: { original: FlatMenuRow }): void {
  void navigateTo(`/app/${row.original.action}`);
}

async function refreshWorkspace(): Promise<void> {
  menusError.value = null;
  menusPending.value = true;
  try {
    await auth.fetchMenus();
  } catch (err: unknown) {
    menusError.value = err instanceof Error ? err.message : 'Unable to load workspace menus.';
  } finally {
    menusPending.value = false;
  }

  if (auth.isAdmin.value) {
    await refreshModels();
  }
}
</script>

<template>
  <div class="flex flex-col gap-6">
    <div class="flex flex-wrap items-center justify-between gap-4">
      <div>
        <h1 class="text-2xl font-semibold tracking-tight">
          {{ t('workspaceHome.title') }}
        </h1>
        <p class="text-sm text-muted">
          {{ t('workspaceHome.signedInAs', { name: auth.me.value?.name || 'User' }) }}
        </p>
      </div>

      <div class="flex items-center gap-2">
        <UButton
          v-if="homeAction"
          :label="th ? 'ไปที่งานของฉัน' : 'Go to my work'"
          icon="i-lucide-briefcase"
          :to="`/app/${homeAction}`"
          color="primary"
          size="sm"
        />
        <UButton
          :label="t('common.refresh')"
          icon="i-lucide-refresh-cw"
          color="neutral"
          variant="ghost"
          size="sm"
          :loading="pending"
          @click="refreshWorkspace"
        />
      </div>
    </div>

    <UAlert
      v-if="fetchError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      title="Failed to load workspace data"
      :description="fetchError"
    >
      <template #actions>
        <UButton
          label="Retry"
          color="error"
          variant="outline"
          size="xs"
          :loading="pending"
          @click="refreshWorkspace"
        />
      </template>
    </UAlert>

    <UPageGrid>
      <UPageCard
        v-if="auth.isAdmin.value"
        :title="t('workspaceHome.modelsTitle', { count: modelsCount })"
        :description="t('workspaceHome.modelsDesc')"
        icon="i-lucide-database"
      >
        <template #footer>
          <UButton
            :label="t('workspaceHome.openModels')"
            to="/studio/models"
            trailing-icon="i-lucide-arrow-right"
            color="neutral"
            variant="outline"
            size="sm"
          />
        </template>
      </UPageCard>

      <UPageCard
        :title="t('workspaceHome.activeMenusTitle', { count: flatMenus.length })"
        :description="
          auth.isAdmin.value
            ? t('workspaceHome.activeMenusDescAdmin')
            : t('workspaceHome.activeMenusDescUser')
        "
        icon="i-lucide-panels-top-left"
      >
        <template v-if="auth.isAdmin.value" #footer>
          <UButton
            :label="t('workspaceHome.openViews')"
            to="/studio/views"
            trailing-icon="i-lucide-arrow-right"
            color="neutral"
            variant="outline"
            size="sm"
          />
        </template>
      </UPageCard>

      <UPageCard
        :title="t('workspaceHome.companyTitle')"
        :description="
          auth.activeCompany.value !== null
            ? t('workspaceHome.companyDescActive', { name: activeCompanyName })
            : t('workspaceHome.companyDescDefault')
        "
        icon="i-lucide-building-2"
      >
        <template v-if="auth.isAdmin.value" #footer>
          <UButton
            :label="t('workspaceHome.setup')"
            to="/admin/company"
            trailing-icon="i-lucide-arrow-right"
            color="neutral"
            variant="outline"
            size="sm"
          />
        </template>
      </UPageCard>
    </UPageGrid>

    <UCard>
      <template #header>
        <div class="flex items-center justify-between gap-2">
          <div>
            <h2 class="text-base font-semibold">
              {{ t('workspaceHome.quickLaunch') }}
            </h2>
            <p class="text-xs text-muted">
              {{ t('workspaceHome.quickLaunchDesc') }}
            </p>
          </div>
          <UBadge
            :label="t('common.items', { count: visibleRows.length })"
            color="neutral"
            variant="subtle"
            size="xs"
            class="font-mono nexa-tabular"
          />
        </div>
        <div v-if="flatMenus.length > 0" class="mt-3 flex flex-col gap-3">
          <UInput
            v-model="search"
            icon="i-lucide-search"
            :placeholder="th ? 'ค้นหาเมนู…' : 'Search menus…'"
            size="sm"
            class="w-full sm:max-w-xs"
          />
          <UTabs v-model="activeTab" :items="tabs" :content="false" size="xs" variant="link" class="overflow-x-auto" />
        </div>
      </template>

      <UEmpty
        v-if="flatMenus.length > 0 && visibleRows.length === 0"
        icon="i-lucide-search-x"
        :title="activeTab === 'pinned' && !search ? (th ? 'ยังไม่มีเมนูที่ปักหมุด' : 'No pinned menus yet') : (th ? 'ไม่พบเมนู' : 'No matching menus')"
        :description="activeTab === 'pinned' && !search ? (th ? 'กด ☆ หน้าชื่อเมนูเพื่อปักหมุดไว้ด้านบน' : 'Click ☆ next to a menu to keep it on top.') : undefined"
      />

      <UEmpty
        v-else-if="flatMenus.length === 0 && !pending"
        icon="i-lucide-compass"
        :title="t('workspaceHome.noMenusTitle')"
        :description="
          auth.isAdmin.value
            ? t('workspaceHome.noMenusDescAdmin')
            : t('workspaceHome.noMenusDescUser')
        "
      >
        <template v-if="auth.isAdmin.value" #actions>
          <UButton
            :label="t('workspaceHome.goToCompanyPacks')"
            to="/admin/company"
            trailing-icon="i-lucide-arrow-right"
            color="primary"
          />
        </template>
      </UEmpty>

      <template v-else>
        <div class="hidden sm:block">
          <UTable
            :data="visibleRows"
            :columns="columns"
            :loading="pending"
            :on-select="openRow"
            :ui="{ tr: 'cursor-pointer hover:bg-elevated/50' }"
          >
            <template #pin-cell="{ row }">
              <UButton
                :icon="'i-lucide-star'"
                :class="isPinned(row.original.xmlId) ? '[&_svg]:fill-current' : 'opacity-40 hover:opacity-100'"
                :color="isPinned(row.original.xmlId) ? 'warning' : 'neutral'"
                variant="ghost"
                size="xs"
                :aria-label="isPinned(row.original.xmlId) ? (th ? 'เลิกปักหมุด' : 'Unpin') : (th ? 'ปักหมุด' : 'Pin')"
                :aria-pressed="isPinned(row.original.xmlId)"
                @click.stop="togglePin(row.original.xmlId)"
              />
            </template>

            <template #name-cell="{ row }">
              <div :title="row.original.action">
                <p class="font-medium text-sm">
                  {{ row.original.name }}
                </p>
                <p v-if="row.original.group" class="text-xs text-muted">
                  {{ row.original.group }}
                </p>
              </div>
            </template>

            <template #action-cell="{ row }">
              <code class="text-xs text-muted">{{ row.original.action }}</code>
            </template>

            <template #open-cell="{ row }">
              <div class="flex justify-end">
                <UButton
                  :to="`/app/${row.original.action}`"
                  :aria-label="t('common.open')"
                  icon="i-lucide-arrow-right"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  @click.stop
                />
              </div>
            </template>
          </UTable>
        </div>

        <div class="flex flex-col gap-2 sm:hidden">
          <NuxtLink v-for="item in visibleRows" :key="item.xmlId" :to="`/app/${item.action}`" class="block">
            <UCard class="hover:bg-elevated/50">
              <div class="flex items-center justify-between gap-3">
              <div>
                <p class="font-medium text-sm">
                  {{ item.name }}
                </p>
                <p v-if="item.group" class="text-xs text-muted">
                  {{ item.group }}
                </p>
                <code v-if="devMode" class="text-xs text-muted">{{ item.action }}</code>
              </div>
              <UIcon name="i-lucide-chevron-right" class="size-4 text-muted shrink-0" />
              </div>
            </UCard>
          </NuxtLink>
        </div>
      </template>
    </UCard>
  </div>
</template>
