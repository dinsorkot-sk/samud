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
  return { devMode, toggleDevMode };
}
