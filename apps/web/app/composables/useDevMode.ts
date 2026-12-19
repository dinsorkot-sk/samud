import type { MenuNode } from '~/composables/useAuthStore';

/**
 * Developer Mode: per-browser switch that reveals technical details (action XML ids, technical menus).
 * Off by default so everyday users see business labels only. Display preference only: no rights depend on it.
 */
export function useDevMode() {
  const devMode = useCookie<boolean>('nexa_dev_mode', {
    default: () => false,
    sameSite: 'lax',
    maxAge: 60 * 60 * 24 * 365,
  });
  function toggleDevMode(): void {
    devMode.value = !devMode.value;
  }
  /** Hides Settings › Technical and the per-model Studio entries unless Developer Mode is on. */
  function visibleMenus(nodes: MenuNode[]): MenuNode[] {
    if (devMode.value) return nodes;
    return nodes
      .filter((n) => !isTechnicalMenu(n))
      .map((n) => ({ ...n, children: visibleMenus(n.children) }))
      .filter((n) => Boolean(n.action) || n.children.length > 0);
  }
  return { devMode, toggleDevMode, visibleMenus };
}

export function isTechnicalMenu(node: MenuNode): boolean {
  return node.xmlId === 'base.menu_technical' || node.xmlId.startsWith('studio.');
}
