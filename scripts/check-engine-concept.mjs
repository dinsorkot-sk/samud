#!/usr/bin/env node
// Concept guard: packages/engine must stay free of business logic.
// Business models, tax rules and domain formulas belong in data-only packs (apps/api/packs/).
// Fails when engine source references business model names or tax-specific terms.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const ENGINE_SRC = join(ROOT, 'packages', 'engine', 'src');

const RULES = [
  {
    name: 'business model name',
    re: /['"`](account|sale|purchase|stock|hr|pos|mrp|crm|payroll|project|helpdesk|website|l10n_th|th_[a-z]+)\.[a-z_.]+['"`]/,
  },
  { name: 'Thai/tax-specific term', re: /\b(withholding|vat_rate|pnd\d*|ภ\.พ|ภ\.ง\.ด|social_security)\b/i },
  { name: 'pack-specific identifier', re: /['"`]th_(accounting|sales|crm|purchasing|inventory|hr|payroll|project|pos|mrp)['"`]/ },
];

const ALLOW_MARKER = 'samud-concept-allow';

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|mts|js|mjs)$/.test(entry) && !/\.test\./.test(entry)) out.push(p);
  }
  return out;
}

const violations = [];
for (const file of walk(ENGINE_SRC)) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, i) => {
    if (line.includes(ALLOW_MARKER)) return;
    for (const rule of RULES) {
      if (rule.re.test(line)) {
        violations.push(`${relative(ROOT, file)}:${i + 1} [${rule.name}] ${line.trim()}`);
      }
    }
  });
}

if (violations.length) {
  console.error('Engine concept guard FAILED: business logic must live in data-only packs, not packages/engine.\n');
  for (const v of violations) console.error(`  ${v}`);
  console.error(`\nMove it to a pack, or make it a generic primitive. Justified exceptions: add "// ${ALLOW_MARKER}: <reason>".`);
  process.exit(1);
}
console.log('Engine concept guard passed: no business logic found in packages/engine.');
