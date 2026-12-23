import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { localizeFields, localizeLabel } from '../app/utils/metaLabel';

const packs = join(__dirname, '..', '..', '..', 'apps', 'api', 'packs');
const THAI = /[\u0E00-\u0E7F]/;

interface PackField { label?: string; selection?: Array<[string, string]> }
interface PackStep {
  field?: PackField;
  view?: { arch?: unknown };
  menu?: { context?: { nx_cards?: Array<{ label: string }> } };
  record?: { model: string; values?: { name?: string } };
}

/** Every text of a pack that a screen shows as a label. */
function shippedLabels(): string[] {
  const texts = new Set<string>();
  const add = (text: unknown): void => { if (typeof text === 'string' && text.trim()) texts.add(text); };
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (typeof node === 'object' && node !== null) {
      const { string: label, title } = node as Record<string, unknown>;
      add(label);
      add(title);
      Object.values(node).forEach(walk);
    }
  };
  for (const file of readdirSync(packs).filter((f) => f.endsWith('.json'))) {
    const pack = JSON.parse(readFileSync(join(packs, file), 'utf8')) as { steps?: PackStep[] };
    for (const step of pack.steps ?? []) {
      add(step.field?.label);
      for (const option of step.field?.selection ?? []) add(option[1]);
      walk(step.view?.arch);
      for (const card of step.menu?.context?.nx_cards ?? []) add(card.label);
      if (step.record && ['ir.button', 'ir.actions.report'].includes(step.record.model)) add(step.record.values?.name);
    }
  }
  return [...texts].sort();
}

describe('Thai labels of server metadata', () => {
  it('cover every field, option, section, button and card shipped by the starter packs', () => {
    const labels = shippedLabels();
    expect(labels.length).toBeGreaterThan(500);
    // "LINE OA" is a product name, the same in both languages
    expect(labels.filter((text) => !THAI.test(localizeLabel(text, 'th')))).toEqual(['LINE OA']);
  });

  it('change only what is shown, and leave unknown and English texts alone', () => {
    const fields = { x_a: { type: 'selection', string: 'Status', selection: [['draft', 'Draft'], ['mine', 'My own step']] as Array<[string, string]> } };
    const th = localizeFields(fields, 'th').x_a!;
    expect(THAI.test(th.string)).toBe(true);
    expect(th.selection.map(([value]) => value)).toEqual(['draft', 'mine']);
    expect(th.selection[1]![1]).toBe('My own step');
    expect(localizeFields(fields, 'en')).toEqual(fields);
    expect(localizeLabel('constructor', 'th')).toBe('constructor');
  });
});
