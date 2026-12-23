import type { FieldProblem, FieldSettings, FieldState } from '~/utils/field';

/** Field-tracking requests of the active company, with the company's own words for a job and its states. */
export function useField() {
  const api = useApi();
  const { activeCompany } = useAuthStore();
  const { t, locale } = useI18n();
  const settings = ref<FieldSettings | null>(null);

  const get = <T>(path: string, query: Record<string, string | number | undefined> = {}) =>
    api.get<T>(`/field/${path}`, { ...query, company: activeCompany.value ?? undefined });
  const post = <T>(path: string, body: Record<string, unknown> = {}) =>
    api.post<T>(`/field/${path}`, { ...body, ...(activeCompany.value ? { company: activeCompany.value } : {}) });

  async function loadSettings(): Promise<FieldSettings> {
    const company = activeCompany.value;
    const answer = await get<FieldSettings>('config');
    // a late answer must not bring back the settings of the company the user just left
    if (company === activeCompany.value) settings.value = answer;
    return answer;
  }

  const jobWord = computed(() => settings.value?.labels.job ?? t('field.job'));
  const stateLabel = (state: FieldState): string => (state === 'cancelled' ? null : settings.value?.labels[state]) ?? t(`field.states.${state}`);
  const problemLabel = (problem: FieldProblem): string => t(`field.problems.${problem}`);
  const time = (iso: string | null | undefined): string => clockTime(iso, locale.value);
  const messageOf = (error: unknown): string => (error instanceof Error && error.message ? error.message : t('field.failed'));

  return { settings, get, post, loadSettings, jobWord, stateLabel, problemLabel, time, messageOf, activeCompany };
}
