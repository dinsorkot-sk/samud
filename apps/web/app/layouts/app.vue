<script setup lang="ts">
import type { DropdownMenuItem, NavigationMenuItem } from '@nuxt/ui';
import CommandPalette from '~/components/shell/CommandPalette.vue';
import LocaleSwitcher from '~/components/shell/LocaleSwitcher.vue';
import type { MenuNode } from '~/composables/useAuthStore';
import type { BusStreamEvent } from '~/composables/useBus';

interface CompanyRecord {
  id: number;
  name?: string;
}

interface PlatformTenantResponse {
  plan?: string;
}

const api = useApi();
const auth = useAuthStore();
const { devMode, toggleDevMode, visibleMenus } = useDevMode();
const route = useRoute();
const { menuLabel } = useMenuLabel();
const bus = useBus();
const toast = useToast();
const { tenant } = useTenantResolver();
const { t } = useI18n();

useHead({
  htmlAttrs: {
    class: 'overflow-hidden print:overflow-visible',
  },
});

const sidebarOpen = ref(false);
const commandPaletteOpen = ref(false);
// shared with pages (e.g. the home card) so they show company names, not ids
const companyNames = useState<Record<number, string>>('samud_company_names', () => ({}));
const tenantPlan = ref<string | null>(null);
let unsubscribeBus: (() => void) | null = null;

async function fetchCompanyNames(companyIds: number[]): Promise<void> {
  if (companyIds.length === 0) {
    companyNames.value = {};
    return;
  }
  try {
    const response = await api.post<{ records?: CompanyRecord[] }>(
      '/model/res.company/read',
      {
        ids: companyIds,
        fields: ['id', 'name'],
      },
    );
    const nextNames: Record<number, string> = {};
    for (const record of response.records ?? []) {
      if (typeof record.id === 'number' && typeof record.name === 'string' && record.name.trim()) {
        nextNames[record.id] = record.name.trim();
      }
    }
    companyNames.value = nextNames;
  } catch {
    // Fall back to Company #<id> when res.company read is unavailable
  }
}

async function fetchTenantPlan(): Promise<void> {
  try {
    const response = await api.get<PlatformTenantResponse>('/platform/tenant');
    if (typeof response?.plan === 'string' && response.plan.trim()) {
      tenantPlan.value = response.plan.trim();
    }
  } catch {
    // Ignore tenant plan fetch errors gracefully
  }
}

function formatBusToast(event: BusStreamEvent): { title: string; description?: string } {
  const data = event.data;
  if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    const title = typeof record.title === 'string' && record.title.trim()
      ? record.title.trim()
      : event.event;
    const description = typeof record.message === 'string' && record.message.trim()
      ? record.message.trim()
      : event.channel;
    return { title, description };
  }
  return {
    title: event.event,
    description: event.channel,
  };
}

watch(
  () => auth.me.value?.companyIds,
  (ids) => {
    if (import.meta.client && ids && ids.length > 0) {
      void fetchCompanyNames(ids);
    }
  },
  { immediate: true },
);

onMounted(() => {
  void fetchTenantPlan();
  unsubscribeBus = bus.onEvent((event) => {
    if (event.event === 'bus.ready') return;
    const { title, description } = formatBusToast(event);
    toast.add({
      title,
      description,
      color: 'info',
      icon: 'i-lucide-bell',
    });
  });
  bus.connect();
});

onBeforeUnmount(() => {
  unsubscribeBus?.();
  unsubscribeBus = null;
  bus.disconnect();
});

const planLabel = computed(() => {
  const raw = (tenantPlan.value || auth.me.value?.plan || 'Starter').trim();
  if (!raw) return 'Starter';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
});

// Admin Console: 13 entries grouped into 3 collapsible sections; open sections are remembered per browser.
const adminNavItems = computed<NavigationMenuItem[]>(() => {
  if (!auth.isAdmin.value) return [];
  return [
    {
      label: t('appShell.adminConsole'),
      type: 'label',
    },
    {
      label: t('sidebar.studioBuilder'),
      icon: 'i-lucide-hammer',
      value: 'admin-studio',
      children: [
        { label: t('appShell.studioHome'), icon: 'i-lucide-layout-dashboard', to: '/app' },
        { label: t('appShell.modelsFields'), icon: 'i-lucide-database', to: '/studio/models' },
        { label: t('appShell.viewsButtons'), icon: 'i-lucide-panels-top-left', to: '/studio/views' },
        { label: t('sidebar.reportDesigner'), icon: 'i-lucide-printer', to: '/studio/reports' },
        { label: t('sidebar.automation'), icon: 'i-lucide-zap', to: '/studio/automation' },
        { label: t('appShell.studioCopilot'), icon: 'i-lucide-sparkles', to: '/studio/copilot' },
      ],
    },
    {
      label: t('sidebar.usersAccess'),
      icon: 'i-lucide-shield',
      value: 'admin-access',
      children: [
        { label: t('appShell.rolesAccess'), icon: 'i-lucide-shield-check', to: '/admin/roles' },
        { label: t('appShell.usersInvites'), icon: 'i-lucide-users', to: '/admin/users' },
      ],
    },
    {
      label: t('sidebar.organization'),
      icon: 'i-lucide-building',
      value: 'admin-org',
      children: [
        { label: t('appShell.companyPacks'), icon: 'i-lucide-building-2', to: '/admin/company' },
        { label: t('appShell.packMarketplace'), icon: 'i-lucide-package', to: '/studio/marketplace' },
        { label: t('sidebar.integrations'), icon: 'i-lucide-plug', to: '/admin/integrations' },
        { label: t('appShell.planBilling'), icon: 'i-lucide-credit-card', to: '/admin/billing' },
        { label: t('appShell.tenantControlPlane'), icon: 'i-lucide-server-cog', to: '/platform/tenants' },
      ],
    },
  ];
});

const adminOpen = useCookie<string[]>('samud_admin_nav_open', {
  default: () => ['admin-studio'],
  sameSite: 'lax',
  maxAge: 60 * 60 * 24 * 365,
});
// The section holding the current page is always open, so the active entry is never hidden.
watch(
  () => route.path,
  (path) => {
    const owner = adminNavItems.value.find((g) => g.children?.some((c) => typeof c.to === 'string' && (path === c.to || path.startsWith(`${c.to}/`))));
    const key = owner?.value;
    if (key && !adminOpen.value.includes(key)) adminOpen.value = [...adminOpen.value, key];
  },
  { immediate: true },
);
const adminOpenModel = computed<string[]>({
  get: () => adminOpen.value,
  set: (v) => { adminOpen.value = Array.isArray(v) ? v : []; },
});

function mapMenuNode(node: MenuNode): NavigationMenuItem {
  return {
    label: menuLabel(node.name),
    ...(node.badge ? { badge: { label: String(node.badge), color: 'primary' as const, variant: 'subtle' as const, size: 'sm' as const } } : {}),
    to: node.action ? `/app/${node.action}` : undefined,
    children: node.children.length > 0 ? node.children.map(mapMenuNode) : undefined,
  };
}

const workspaceNavItems = computed<NavigationMenuItem[]>(() => {
  const mapped = visibleMenus(auth.menus.value).map(mapMenuNode);
  const posItem: NavigationMenuItem = {
    label: t('sidebar.pos'),
    icon: 'i-lucide-shopping-cart',
    to: '/app/pos',
  };
  const shopItem: NavigationMenuItem = {
    label: t('sidebar.storefront'),
    icon: 'i-lucide-store',
    to: '/shop',
  };
  // POS / Storefront are custom pages, not pack menus: show them only when the user can see a menu of the
  // backing pack (/ui/menus already filters by installed packs and the user's groups).
  const hasPackMenu = (pack: string) => {
    const prefix = `pack_${pack}.`;
    const visit = (nodes: MenuNode[]): boolean => nodes.some((n) => n.xmlId.startsWith(prefix) || visit(n.children));
    return visit(auth.menus.value);
  };
  return [
    {
      label: t('appShell.workspace'),
      type: 'label',
    },
    { label: t('sidebar.todos'), icon: 'i-lucide-list-checks', to: '/app/todos' },
    ...mapped,
    ...(hasPackMenu('th_pos') ? [posItem] : []),
    ...(hasPackMenu('th_ecommerce') ? [shopItem] : []),
  ];
});

const companyOptions = computed(() =>
  (auth.me.value?.companyIds ?? []).map((id) => ({
    label: companyNames.value[id] || t('appShell.companyFallback', { id }),
    value: id,
  })),
);

const selectedCompany = computed({
  get: () => auth.activeCompany.value ?? undefined,
  set: (val: number | undefined) => {
    auth.setActiveCompany(val ?? null);
  },
});

const userMenuItems = computed<DropdownMenuItem[][]>(() => [
  [
    {
      label: auth.me.value?.name || t('appShell.account'),
      type: 'label',
    },
  ],
  [
    {
      label: t('appShell.securitySettings'),
      icon: 'i-lucide-lock',
      to: '/settings/security',
    },
    {
      label: t('appShell.docsManual'),
      icon: 'i-lucide-book-open',
      to: '/docs',
    },
    {
      label: t('appShell.updatesChangelog'),
      icon: 'i-lucide-sparkles',
      to: '/updates',
    },
  ],
  [
    {
      label: t('common.signOut'),
      icon: 'i-lucide-log-out',
      color: 'error',
      onSelect: () => auth.logout(),
    },
  ],
]);
</script>

<template>
  <UDashboardGroup>
    <UDashboardSidebar
      v-model:open="sidebarOpen"
      collapsible
      resizable
      class="bg-elevated/25"
    >
      <template #header="{ collapsed }">
        <div class="flex items-center justify-between gap-2 w-full">
          <div v-if="!collapsed" class="flex items-center gap-2 min-w-0">
            <SamudBrandMark size="sm" />
            <UBadge
              :label="planLabel"
              color="primary"
              variant="subtle"
              size="xs"
              class="font-mono"
            />
          </div>
          <UDashboardSidebarCollapse />
        </div>
      </template>

      <template #default="{ collapsed }">
        <div class="flex flex-col gap-4">
          <UNavigationMenu
            v-if="adminNavItems.length > 0"
            v-model="adminOpenModel"
            type="multiple"
            :collapsed="collapsed"
            :items="adminNavItems"
            orientation="vertical"
          />

          <UNavigationMenu
            v-if="workspaceNavItems.length > 0"
            :collapsed="collapsed"
            :items="workspaceNavItems"
            orientation="vertical"
          />
        </div>
      </template>

      <template #footer="{ collapsed }">
        <div class="flex items-center justify-between gap-2 w-full">
          <UButton
            v-if="!collapsed"
            :label="auth.me.value?.tenant || tenant || 'default'"
            icon="i-lucide-globe"
            color="neutral"
            variant="ghost"
            size="xs"
            class="truncate"
          />
          <div class="flex items-center gap-1">
            <UTooltip :text="devMode ? t('sidebar.devModeOn') : t('sidebar.devModeOff')">
              <UButton
                icon="i-lucide-code-xml"
                :color="devMode ? 'primary' : 'neutral'"
                :variant="devMode ? 'soft' : 'ghost'"
                size="xs"
                :aria-pressed="devMode"
                :aria-label="t('sidebar.devMode')"
                @click="toggleDevMode"
              />
            </UTooltip>
            <LocaleSwitcher size="xs" />
            <UColorModeButton size="xs" />
          </div>
        </div>
      </template>
    </UDashboardSidebar>

    <UDashboardPanel>
      <template #header>
        <!-- phones: the menu button keeps its size, the company name shrinks, search and account are icons -->
        <UDashboardNavbar :ui="{ left: 'shrink-0', right: 'flex-1 min-w-0 shrink justify-end' }">
          <template #right>
            <div class="flex flex-1 items-center justify-end gap-2 min-w-0">
              <UDashboardSearchButton size="sm" collapsed class="sm:hidden shrink-0 order-1" />
              <UDashboardSearchButton size="sm" class="hidden sm:flex shrink-0" />

              <USelectMenu
                v-if="companyOptions.length > 0"
                v-model="selectedCompany"
                :items="companyOptions"
                value-key="value"
                label-key="label"
                :placeholder="t('appShell.selectCompany')"
                size="sm"
                class="flex-1 min-w-0 sm:flex-none sm:w-40"
              />

              <UDropdownMenu :items="userMenuItems">
                <UButton
                  data-testid="user-menu"
                  :label="auth.me.value?.name || 'User'"
                  :aria-label="auth.me.value?.name || 'User'"
                  icon="i-lucide-user"
                  trailing-icon="i-lucide-chevron-down"
                  color="neutral"
                  variant="ghost"
                  size="sm"
                  class="shrink-0 order-2"
                  :ui="{ label: 'hidden sm:block max-w-40', trailingIcon: 'hidden sm:block' }"
                />
              </UDropdownMenu>
            </div>
          </template>
        </UDashboardNavbar>
      </template>

      <template #body>
        <UContainer class="px-0 sm:px-0 flex flex-col gap-6">
          <slot />
        </UContainer>
      </template>
    </UDashboardPanel>

    <CommandPalette v-model:open="commandPaletteOpen" />
  </UDashboardGroup>
</template>
