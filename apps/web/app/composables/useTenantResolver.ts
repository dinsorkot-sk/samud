export interface TenantResolution {
  tenant: ComputedRef<string | null>;
  isRootDomain: ComputedRef<boolean>;
}

/**
 * Resolves the active tenant slug from the request hostname.
 * Supports `<tenant>.<baseDomain>` and `<tenant>.localhost`, falling back to `defaultTenant`
 * on bare `localhost` / loopback addresses, and `null` on the root marketing domain.
 */
export function useTenantResolver(): TenantResolution {
  const config = useRuntimeConfig();
  const url = useRequestURL();

  const hostname = computed(() => url.hostname.toLowerCase());

  const tenant = computed<string | null>(() => {
    const host = hostname.value;
    const baseDomain = String(config.public.baseDomain || 'samud.app').toLowerCase();
    const defaultTenant = String(config.public.defaultTenant || 'default');

    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
      return defaultTenant;
    }

    if (host.endsWith('.localhost')) {
      const sub = host.slice(0, -'.localhost'.length);
      return sub || defaultTenant;
    }

    if (host === baseDomain || host === `www.${baseDomain}`) {
      return null;
    }

    if (host.endsWith(`.${baseDomain}`)) {
      const sub = host.slice(0, -(`.${baseDomain}`).length);
      return sub || null;
    }

    return defaultTenant;
  });

  const isRootDomain = computed(() => tenant.value === null);

  return {
    tenant,
    isRootDomain,
  };
}
