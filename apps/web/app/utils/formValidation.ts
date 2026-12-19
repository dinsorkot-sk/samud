/** Client-side checks run before a save, so the user sees which field is wrong (under the field) instead of one banner. */

export interface ValidatedFieldMeta {
  type: string;
  string?: string;
  required?: boolean;
  readonly?: boolean;
  relatedOrComputed?: boolean;
}

/** Empty for a required check: 0 is a value for numbers, a boolean is never empty. */
export function isEmptyValue(meta: ValidatedFieldMeta, value: unknown): boolean {
  if (meta.type === 'boolean') return false;
  if (value === null || value === undefined || value === false) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (meta.type === 'many2one') return !(typeof value === 'number' && value > 0) && !(Array.isArray(value) && value.length > 0);
  if (Array.isArray(value)) return meta.type === 'many2many' ? false : value.length === 0;
  return false;
}

/** Required, editable fields (in form order) that have no value. */
export function missingRequired(
  names: string[],
  meta: Record<string, ValidatedFieldMeta | undefined>,
  values: Record<string, unknown>,
  isEditable: (name: string) => boolean = () => true,
): string[] {
  return names.filter((name) => {
    const m = meta[name];
    if (!m?.required || m.readonly || m.relatedOrComputed || !isEditable(name)) return false;
    if (m.type === 'one2many' || m.type === 'many2many') return false;
    return isEmptyValue(m, values[name]);
  });
}

/**
 * The field a server error is about, when it names one: "Field 'Customer' is required" (label or technical name),
 * or a quoted technical name such as 'x_partner_id'.
 */
export function fieldFromServerError(message: string, meta: Record<string, ValidatedFieldMeta | undefined>): string | null {
  const names = Object.keys(meta);
  const required = /Field '([^']+)' is required/.exec(message)?.[1];
  if (required) {
    if (names.includes(required)) return required;
    const byLabel = names.find((n) => meta[n]?.string === required);
    if (byLabel) return byLabel;
  }
  for (const match of message.matchAll(/'([a-z][a-z0-9_.]*)'/g)) {
    const name = match[1]!.split('.').pop()!;
    if (names.includes(name)) return name;
  }
  return null;
}

/** Scrolls to and focuses the first input of `[data-field=name]` (or `[data-cell=key]`) inside `root`. */
export function focusField(root: ParentNode | null | undefined, selector: string): boolean {
  const host = root?.querySelector<HTMLElement>(selector);
  if (!host) return false;
  const target = host.querySelector<HTMLElement>('input:not([disabled]), textarea:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])');
  (target ?? host).scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  target?.focus();
  return Boolean(target);
}
