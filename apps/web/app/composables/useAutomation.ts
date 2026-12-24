import { documentName, dayText, runMoment, type RuleField, type RuleLabels, type RuleView, type SentenceKey, type Words } from '~/utils/automation';
import { systemRule } from '~/utils/systemRules';

/** Requests of the automation pages for the active company, and server words in the user's language. */
export function useAutomation() {
  const api = useApi();
  const { activeCompany } = useAuthStore();
  const { t, locale } = useI18n();
  const { metaLabel, localizeFields } = useMetaLabel();

  const company = () => (activeCompany.value ? { company: activeCompany.value } : {});
  const get = <T>(path: string, query: Record<string, string | number | undefined> = {}) => api.get<T>(`/${path}`, { ...query, ...company() });
  const post = <T>(path: string, body: Record<string, unknown> = {}) => api.post<T>(`/${path}`, { ...body, ...company() });
  const put = <T>(path: string, body: Record<string, unknown>) => api.put<T>(`/${path}`, { ...body, ...company() });
  const del = <T>(path: string) => api.del<T>(`/${path}`, { query: company() });
  const messageOf = (error: unknown): string => (error instanceof Error && error.message ? error.message : t('automation.failed'));

  const documentLabel = (model: string, description: string | undefined): string =>
    (description ? documentName(model, description, locale.value) ?? metaLabel(description) : model);
  const fieldsByName = (fields: RuleField[]): Record<string, RuleField> => localizeFields(Object.fromEntries(fields.map((field) => [field.name, field])));

  /** Labels of a server answer, made ready for sentences. */
  function wordsOf(labels: RuleLabels): Words {
    return {
      say: (key: SentenceKey) => t(`automation.say.${key}`), locale: locale.value,
      labels: { ...labels, fields: Object.fromEntries(Object.entries(labels.fields).map(([model, fields]) => [model, localizeFields(fields)])) },
      documentLabel: (model) => documentLabel(model, labels.models[model]),
    };
  }
  /** Shipped rules have a name in both languages; other rules keep the name people gave them. */
  const ruleName = (key: string, name: string): string => systemRule(key, locale.value)?.name ?? name;
  const isGuard = (rule: Pick<RuleView, 'key' | 'kind'>): boolean => rule.kind === 'system' && systemRule(rule.key, locale.value)?.guard === true;

  function moment(iso: string): string {
    const { day, time, date } = runMoment(iso, new Date(), locale.value);
    return day === 'today' ? t('automation.atToday', { time }) : day === 'yesterday' ? t('automation.atYesterday', { time }) : t('automation.atDate', { date, time });
  }
  const day = (value: string): string => dayText(value, locale.value);

  return { t, locale, activeCompany, get, post, put, del, messageOf, metaLabel, documentLabel, fieldsByName, wordsOf, ruleName, isGuard, moment, day };
}
