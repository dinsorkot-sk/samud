import { LABEL_TH } from '../locales/labels.th';
import { MENU_TH } from '../locales/menus.th';
import { localizeMessage } from './localizeMessage';

export type UiLocale = 'th' | 'en';

/** A label from the server (field, selection, section, button, report) in the user's language; unknown texts stay as they are. */
export function localizeLabel(text: string, locale: UiLocale): string {
  if (locale === 'th') {
    if (Object.hasOwn(LABEL_TH, text)) return LABEL_TH[text]!;
    if (Object.hasOwn(MENU_TH, text)) return MENU_TH[text]!;
  }
  return localizeMessage(text, locale);
}

/** Field metadata with its label, help and selection labels in the user's language. Values and technical names are untouched. */
export function localizeFields<T extends object>(fields: Record<string, T>, locale: UiLocale): Record<string, T> {
  return Object.fromEntries(Object.entries(fields).map(([name, field]) => {
    const { string: label, help, selection } = field as { string?: unknown; help?: unknown; selection?: unknown };
    return [name, {
      ...field,
      ...(typeof label === 'string' ? { string: localizeLabel(label, locale) } : {}),
      ...(typeof help === 'string' ? { help: localizeLabel(help, locale) } : {}),
      ...(Array.isArray(selection) ? {
        selection: selection.map((option: unknown) =>
          Array.isArray(option) && typeof option[1] === 'string' ? [option[0], localizeLabel(option[1], locale)] : option),
      } : {}),
    }];
  }));
}

const PAYMENT_STATES = ['not_paid', 'in_payment', 'partial', 'paid', 'reversed'] as const;

/** Locale key of the text for a payment status, which the server computes as a plain code; null for any other field or value. */
export function paymentStateKey(field: string, value: unknown): `staff.paymentState.${typeof PAYMENT_STATES[number]}` | null {
  if (field !== 'x_payment_state' && field !== 'x_payment_status') return null;
  const state = PAYMENT_STATES.find((known) => known === value);
  return state ? `staff.paymentState.${state}` : null;
}
