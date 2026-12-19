<script setup lang="ts">
import type { CommandPaletteGroup, CommandPaletteItem } from '@nuxt/ui';
import type { MenuNode } from '~/composables/useAuthStore';

const open = defineModel<boolean>('open', { default: false });

const auth = useAuthStore();
const { t } = useI18n();
const { menuLabel } = useMenuLabel();
// same menus as the sidebar: translated names, Technical entries only in Developer Mode
const { visibleMenus } = useDevMode();

function flattenMenuNodes(nodes: MenuNode[], parentPath?: string): CommandPaletteItem[] {
  const items: CommandPaletteItem[] = [];
  for (const node of nodes) {
    if (node.action) {
      items.push({
        label: menuLabel(node.name),
        suffix: parentPath,
        icon: 'i-lucide-layout-grid',
        to: `/app/${node.action}`,
      });
    }
    if (node.children.length > 0) {
      const nextParent = parentPath ? `${parentPath} / ${menuLabel(node.name)}` : menuLabel(node.name);
      items.push(...flattenMenuNodes(node.children, nextParent));
    }
  }
  return items;
}

const groups = computed<CommandPaletteGroup<CommandPaletteItem>[]>(() => {
  const result: CommandPaletteGroup<CommandPaletteItem>[] = [];

  const workspaceItems = flattenMenuNodes(visibleMenus(auth.menus.value));
  if (workspaceItems.length > 0) {
    result.push({
      id: 'workspace',
      label: t('palette.workspace'),
      items: workspaceItems,
    });
  }

  if (auth.isAdmin.value) {
    result.push({
      id: 'admin-studio',
      label: t('palette.adminStudio'),
      items: [
        {
          label: t('palette.studioHome'),
          icon: 'i-lucide-layout-dashboard',
          to: '/app',
        },
        {
          label: t('palette.models'),
          icon: 'i-lucide-database',
          to: '/studio/models',
        },
        {
          label: t('palette.views'),
          icon: 'i-lucide-panels-top-left',
          to: '/studio/views',
        },
        {
          label: t('palette.studioCopilot'),
          icon: 'i-lucide-sparkles',
          to: '/studio/copilot',
        },
        {
          label: t('palette.packMarketplace'),
          icon: 'i-lucide-package',
          to: '/studio/marketplace',
        },
        {
          label: t('palette.roles'),
          icon: 'i-lucide-shield-check',
          to: '/admin/roles',
        },
        {
          label: t('palette.users'),
          icon: 'i-lucide-users',
          to: '/admin/users',
        },
        {
          label: t('palette.company'),
          icon: 'i-lucide-building-2',
          to: '/admin/company',
        },
        {
          label: t('palette.billing'),
          icon: 'i-lucide-credit-card',
          to: '/admin/billing',
        },
        {
          label: t('palette.tenantControlPlane'),
          icon: 'i-lucide-server-cog',
          to: '/platform/tenants',
        },
      ],
    });
  }

  result.push({
    id: 'quick-actions',
    label: t('palette.quickActions'),
    items: [
      {
        label: t('palette.reconciliation'),
        icon: 'i-lucide-landmark',
        to: '/app/reconciliation',
      },
      {
        label: t('palette.securitySettings'),
        icon: 'i-lucide-lock',
        to: '/settings/security',
      },
      {
        label: t('palette.signOut'),
        icon: 'i-lucide-log-out',
        onSelect: () => {
          void auth.logout();
        },
      },
    ],
  });

  return result;
});
</script>

<template>
  <UDashboardSearch
    v-model:open="open"
    :groups="groups"
    :placeholder="t('palette.placeholder')"
  />
</template>
