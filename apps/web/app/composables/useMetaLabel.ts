import { localizeFields as fieldsIn, localizeLabel } from '~/utils/metaLabel';

/** Labels of server metadata in the user's language (reactive to the language switch). */
export function useMetaLabel() {
  const { locale } = useI18n();
  return {
    metaLabel: (text: string): string => localizeLabel(text, locale.value),
    localizeFields: <T extends object>(fields: Record<string, T>): Record<string, T> => fieldsIn(fields, locale.value),
  };
}
