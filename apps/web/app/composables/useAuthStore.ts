export interface MeResponse {
  uid: number;
  name: string;
  groups: string[];
  companyId: number | null;
  companyIds: number[];
  plan?: string;
  /** Workspace (tenant) the session belongs to. */
  tenant?: string;
  /** window action opened after sign-in (role home), null for the default home */
  homeAction?: string | null;
  /** language of the active company (e.g. th_TH): the default until the user picks a language */
  companyLang?: string | null;
}

export interface MenuNode {
  xmlId: string;
  name: string;
  action?: string;
  sequence: number;
  slug: string;
  /** work-queue counter (menus that opt in) */
  badge?: number;
  children: MenuNode[];
}

const ADMIN_GROUPS = new Set(['base.group_system', 'base.group_erp_manager']);

/**
 * Shared authentication, session, menu, and active company state backed by Nuxt `useCookie` and `useState`.
 */
export function useAuthStore() {
  const token = useCookie<string | null>('nexa_token', {
    default: () => null,
    sameSite: 'lax',
  });

  const companyId = useCookie<number | null>('nexa_company_id', {
    default: () => null,
    sameSite: 'lax',
  });

  const me = useState<MeResponse | null>('nexa_me', () => null);
  const menus = useState<MenuNode[]>('nexa_menus', () => []);
  const suspended = useState<boolean>('nexa_tenant_suspended', () => false);

  const isAuthenticated = computed(() => Boolean(token.value));

  const isAdmin = computed(() =>
    Boolean(me.value?.groups.some((group) => ADMIN_GROUPS.has(group))),
  );

  const activeCompany = computed<number | null>(() => {
    if (companyId.value !== null && me.value?.companyIds.includes(companyId.value)) {
      return companyId.value;
    }
    return me.value?.companyId ?? me.value?.companyIds[0] ?? null;
  });

  function setToken(nextToken: string | null): void {
    token.value = nextToken;
  }

  function setActiveCompany(nextCompanyId: number | null): void {
    companyId.value = nextCompanyId;
  }

  function clearSession(): void {
    token.value = null;
    companyId.value = null;
    me.value = null;
    menus.value = [];
    suspended.value = false;
  }

  async function fetchMe(): Promise<MeResponse> {
    const api = useApi();
    const profile = await api.get<MeResponse>('/auth/me');
    me.value = profile;
    suspended.value = false;

    // the company's language is the default; a language the user picked (LocaleSwitcher) always wins
    const chosen = useCookie<boolean>('nexa_locale_chosen', { default: () => false, sameSite: 'lax', maxAge: 60 * 60 * 24 * 365 });
    if (!chosen.value && profile.companyLang) {
      const lang = profile.companyLang.toLowerCase().startsWith('th') ? 'th' : 'en';
      useCookie<string>('nexa_locale', { sameSite: 'lax' }).value = lang;
    }

    if (
      companyId.value === null
      || !profile.companyIds.includes(companyId.value)
    ) {
      companyId.value = profile.companyId ?? profile.companyIds[0] ?? null;
    }

    return profile;
  }

  async function fetchMenus(): Promise<MenuNode[]> {
    const api = useApi();
    const response = await api.get<{ menus: MenuNode[] }>('/ui/menus');
    menus.value = response.menus;
    return response.menus;
  }

  async function logout(): Promise<void> {
    if (token.value) {
      try {
        const api = useApi();
        await api.post('/auth/logout', {});
      } catch {
        // Ignore logout API errors so local session is always cleared
      }
    }
    clearSession();
    await navigateTo('/login');
  }

  return {
    token,
    companyId,
    me,
    menus,
    suspended,
    isAuthenticated,
    isAdmin,
    activeCompany,
    setToken,
    setActiveCompany,
    clearSession,
    fetchMe,
    fetchMenus,
    logout,
  };
}
