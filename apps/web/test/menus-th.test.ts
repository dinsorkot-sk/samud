import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MENU_TH } from '../app/locales/menus.th';

const root = join(__dirname, '..', '..', '..');

/** Every menu name shipped by base or a starter pack. */
function shippedMenuNames(): string[] {
  const names = new Set<string>();
  const packs = join(root, 'apps', 'api', 'packs');
  for (const file of readdirSync(packs).filter((f) => f.endsWith('.json'))) {
    const pack = JSON.parse(readFileSync(join(packs, file), 'utf8')) as { steps?: Array<{ menu?: { name: string } }> };
    for (const step of pack.steps ?? []) if (step.menu) names.add(step.menu.name);
  }
  const manifest = readFileSync(join(root, 'packages', 'engine', 'src', 'base', 'manifest.ts'), 'utf8');
  for (const m of manifest.matchAll(/xmlId: 'menu_[a-z_]+', name: '([^']+)'/g)) names.add(m[1]!);
  return [...names].sort();
}

describe('Thai menu labels', () => {
  it('translate every menu shipped by base and the starter packs', () => {
    const names = shippedMenuNames();
    expect(names.length).toBeGreaterThan(50);
    expect(names.filter((n) => !MENU_TH[n])).toEqual([]);
  });
});
