import { staffButtonLabelKey } from './useStaffRole';

export interface ButtonState {
  enabled: boolean;
  reason?: 'guard' | 'access' | 'blocked' | 'error';
  message?: string;
}

/** A workflow button of a record, as answered by `/ui/buttons/<model>` (ir.button plus whether it can be pressed now). */
export interface ButtonInfo {
  name: string | null;
  action: string | null;
  method: string | null;
  guard: string | null;
  /** primary / secondary / warning / danger (from ir.button.kind) */
  kind?: string;
  /** question asked before running (ir.button.confirm) */
  confirm?: string | null;
  records?: Record<number, ButtonState>;
}

type ButtonColor = 'primary' | 'neutral' | 'warning' | 'error';
interface ButtonStyle { color: ButtonColor; variant: 'solid' | 'outline' | 'soft' }
const BUTTON_STYLE: Record<string, ButtonStyle> = {
  primary: { color: 'primary', variant: 'solid' },
  secondary: { color: 'neutral', variant: 'outline' },
  warning: { color: 'warning', variant: 'soft' },
  danger: { color: 'error', variant: 'outline' },
};

export function recordButtonKey(btn: ButtonInfo): string {
  return btn.action || btn.method || btn.name || 'btn';
}

export function recordButtonState(btn: ButtonInfo, recordId: number | null): ButtonState {
  if (recordId === null) return { enabled: false };
  return btn.records?.[recordId] ?? { enabled: true };
}

/**
 * A step that belongs to another role or another stage of the record is not this user's work, so it is not offered.
 * A step stopped by a business rule stays visible with its reason: the user can do something about it.
 */
export function isButtonOffered(btn: ButtonInfo, recordId: number | null): boolean {
  const { enabled, reason } = recordButtonState(btn, recordId);
  return enabled || (reason !== 'access' && reason !== 'guard');
}

/** The one next step to put on a card: the first `primary` button the user can press on that record now. */
export function nextStepButton(buttons: readonly ButtonInfo[], recordId: number): ButtonInfo | null {
  return buttons.find((btn) => btn.kind === 'primary' && btn.records?.[recordId]?.enabled) ?? null;
}

/** How many records one `/ui/buttons` call may ask about: the server allows 20 records and 100 records x buttons. */
export function buttonProbeChunk(buttonCount: number): number {
  return Math.max(1, Math.min(20, Math.floor(100 / Math.max(1, buttonCount))));
}

export function recordButtonNeedsConfirm(btn: ButtonInfo): boolean {
  // explicit metadata wins; the name heuristic stays for buttons that declare nothing
  if (btn.confirm || btn.kind === 'danger') return true;
  if (btn.kind && btn.kind !== 'secondary') return false;
  return requiresConfirmationButton(btn);
}

export function recordButtonStyle(btn: ButtonInfo | null): ButtonStyle {
  return BUTTON_STYLE[btn?.kind ?? 'secondary'] ?? BUTTON_STYLE.secondary!;
}

/** Texts of workflow buttons in the user's language. */
export function useRecordButtons() {
  const { t, locale } = useI18n();
  const { metaLabel } = useMetaLabel();
  function buttonLabel(btn: ButtonInfo | null): string {
    if (!btn) return '';
    const key = staffButtonLabelKey(btn.action || btn.method);
    if (key) return t(key as Parameters<typeof t>[0]);
    return btn.name ? metaLabel(btn.name) : recordButtonKey(btn);
  }
  function confirmText(btn: ButtonInfo | null): string {
    return btn?.confirm ? localizeMessage(btn.confirm, locale.value) : t('staff.confirmActionDesc');
  }
  return { buttonLabel, confirmText };
}
