import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const packs = join(__dirname, '../packs');

/** The default type of x_move is a customer invoice, so a script that leaves it out takes an invoice number for a stock or cost entry. */
describe('journal entries created by pack scripts', () => {
  it('always name their type', () => {
    const missing: string[] = [];
    let found = 0;
    for (const file of readdirSync(packs).filter((name) => name.endsWith('.json'))) {
      const { steps } = JSON.parse(readFileSync(join(packs, file), 'utf8')) as { steps: { record?: { id: string; values: { code?: unknown } } }[] };
      for (const { record } of steps) {
        const code = typeof record?.values.code === 'string' ? record.values.code : '';
        for (const { 1: values } of code.matchAll(/model\('x_move'\)\.create\(([^)]*)/g)) {
          found += 1;
          const named = values!.startsWith('{') ? values! : (code.match(new RegExp(`const ${values} = \\{[^}]*`))?.[0] ?? '');
          if (!named.includes('x_move_type')) missing.push(`${file}: ${record!.id}`);
        }
      }
    }
    expect(found).toBeGreaterThan(10);
    expect(missing).toEqual([]);
  });
});
