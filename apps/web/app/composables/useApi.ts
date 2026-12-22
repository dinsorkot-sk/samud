export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  skipAuthRedirect?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function shouldInjectCompanyContext(path: string, method: string): boolean {
  if (method !== 'POST') return false;
  return path.startsWith('/model/') || path.startsWith('/ui/buttons/');
}

/**
 * Typed API client wrapping `$fetch` with Bearer auth, tenant header,
 * company context injection, and 401/403 handling.
 */
export function useApi() {
  const config = useRuntimeConfig();
  const { tenant } = useTenantResolver();
  const token = useCookie<string | null>('samud_token', {
    default: () => null,
    sameSite: 'lax',
  });
  const companyId = useCookie<number | null>('samud_company_id', {
    default: () => null,
    sameSite: 'lax',
  });
  // read in the setup context (not after an await) to localize error messages
  const localeCookie = useCookie<string | null>('samud_locale');

  async function request<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
    const method = options.method ?? 'GET';
    const baseURL = String(config.public.apiBase || '/api');

    const headers: Record<string, string> = {
      ...(options.headers ?? {}),
    };

    if (token.value) {
      headers.Authorization = `Bearer ${token.value}`;
    }
    if (tenant.value) {
      headers['x-samud-tenant'] = tenant.value;
    }

    let body = options.body;
    if (shouldInjectCompanyContext(path, method) && companyId.value !== null) {
      if (body === undefined) {
        body = { context: { companyIds: [companyId.value] } };
      } else if (isPlainRecord(body)) {
        const existingContext = isPlainRecord(body.context) ? body.context : {};
        if (!Array.isArray(existingContext.companyIds)) {
          body = {
            ...body,
            context: {
              ...existingContext,
              companyIds: [companyId.value],
            },
          };
        }
      }
    }

    try {
      return await $fetch<T>(path, {
        baseURL,
        method,
        headers,
        query: options.query,
        body: body as BodyInit | Record<string, unknown> | null | undefined,
      });
    } catch (err: unknown) {
      const fetchError = err as {
        status?: number;
        statusCode?: number;
        data?: { message?: string; code?: string; error?: string | { type?: string; message?: string } };
        message?: string;
      };
      const status = fetchError.status ?? fetchError.statusCode ?? 500;
      const nestedError = fetchError.data?.error;
      const nestedMessage = typeof nestedError === 'string'
        ? nestedError
        : nestedError && typeof nestedError === 'object'
          ? nestedError.message
          : undefined;
      const message =
        fetchError.data?.message
        ?? nestedMessage
        ?? fetchError.message
        ?? 'Request failed';
      const code = fetchError.data?.code;

      if (status === 401 && !options.skipAuthRedirect) {
        token.value = null;
        const me = useState('samud_me', () => null);
        const menus = useState('samud_menus', () => []);
        me.value = null;
        menus.value = [];

        const route = useRoute();
        if (route.path !== '/login' && route.path !== '/signup') {
          await navigateTo({
            path: '/login',
            query: { redirect: route.fullPath },
          });
        }
      }

      if (status === 403 && code === 'TENANT_SUSPENDED') {
        const suspended = useState<boolean>('samud_tenant_suspended', () => false);
        suspended.value = true;
      }

      // bilingual server messages: keep the user's language only
      const lang = localeCookie.value === 'th' ? 'th' : 'en';
      throw new ApiError(status, localizeMessage(message, lang), code, fetchError.data);
    }
  }

  return {
    request,
    get: <T>(path: string, query?: ApiRequestOptions['query']) =>
      request<T>(path, { method: 'GET', query }),
    post: <T>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, 'method' | 'body'>) =>
      request<T>(path, { ...options, method: 'POST', body }),
    put: <T>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, 'method' | 'body'>) =>
      request<T>(path, { ...options, method: 'PUT', body }),
    patch: <T>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, 'method' | 'body'>) =>
      request<T>(path, { ...options, method: 'PATCH', body }),
    del: <T>(path: string, options?: Omit<ApiRequestOptions, 'method'>) =>
      request<T>(path, { ...options, method: 'DELETE' }),
  };
}
