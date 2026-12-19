import { MENU_TH } from '~/locales/menus.th';

/** Menu label in the user's language: Thai from the menu dictionary, otherwise the server name. */
export function useMenuLabel() {
  const { locale } = useI18n();
  function menuLabel(name: string): string {
    return locale.value === 'th' ? MENU_TH[name] ?? name : name;
  }
  return { menuLabel };
}
