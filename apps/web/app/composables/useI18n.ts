import { en as nuxtUiEn, th as nuxtUiTh } from '@nuxt/ui/locale';
import { enMessages } from '~/locales/en';
import { thMessages } from '~/locales/th';

export type SupportedLocale = 'en' | 'th';

type NestedKeyOf<T, Prefix extends string = ''> = T extends Record<string, unknown>
  ? {
      [K in keyof T & string]: T[K] extends Record<string, unknown>
        ? NestedKeyOf<T[K], `${Prefix}${K}.`>
        : `${Prefix}${K}`;
    }[keyof T & string]
  : never;

export type TranslationKey = NestedKeyOf<typeof enMessages>;

const MESSAGES: Record<SupportedLocale, Record<string, unknown>> = {
  en: enMessages as unknown as Record<string, unknown>,
  th: thMessages as unknown as Record<string, unknown>,
};

function resolvePath(obj: Record<string, unknown>, path: string): string | undefined {
  let current: unknown = obj;
  for (const part of path.split('.')) {
    if (typeof current !== 'object' || current === null || !(part in current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === 'string' ? current : undefined;
}

/** Call in a setup context: on the server the browser's languages come from the request. */
export function defaultLocale(): SupportedLocale {
  return visitorLocale(import.meta.server ? useRequestHeaders(['accept-language'])['accept-language'] : navigator.languages);
}

export function useI18n() {
  const localeCookie = useCookie<SupportedLocale>('samud_locale', {
    default: defaultLocale,
    sameSite: 'lax',
  });

  const localeChosen = useCookie<boolean>('samud_locale_chosen', { default: () => false, sameSite: 'lax', maxAge: 60 * 60 * 24 * 365 });

  const locale = computed<SupportedLocale>({
    get: () => (localeCookie.value === 'th' ? 'th' : 'en'),
    set: (val: SupportedLocale) => {
      localeCookie.value = val === 'th' ? 'th' : 'en';
    },
  });

  const uiLocale = computed(() => (locale.value === 'th' ? nuxtUiTh : nuxtUiEn));

  function setLocale(next: SupportedLocale): void {
    locale.value = next;
    // an explicit choice overrides the company's default language from now on
    localeChosen.value = true;
  }

  function toggleLocale(): void {
    locale.value = locale.value === 'th' ? 'en' : 'th';
  }

  function t(key: TranslationKey, params?: Record<string, string | number>): string {
    const raw =
      resolvePath(MESSAGES[locale.value], key) ??
      resolvePath(MESSAGES.en, key) ??
      key;

    if (!params) return raw;
    return raw.replace(/\{(\w+)\}/g, (_, token: string) =>
      token in params ? String(params[token]) : `{${token}}`,
    );
  }

  return {
    locale,
    uiLocale,
    setLocale,
    toggleLocale,
    t,
    availableLocales: [
      { code: 'th' as const, label: 'ไทย (TH)', shortLabel: 'TH' },
      { code: 'en' as const, label: 'English (EN)', shortLabel: 'EN' },
    ],
  };
}
