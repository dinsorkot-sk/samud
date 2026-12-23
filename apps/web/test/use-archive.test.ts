import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  archiveButtonState, archiveFieldOf, archiveValues, buildFormPayload, canToggleArchived, isArchivedRow, listCountBody,
  listReadBody, readFieldsWithFlag, showArchivedContext, withoutArchiveFlag,
} from '../app/composables/useArchive';

describe('archive helpers', () => {
  it('finds the flag only from the archive marker of fields_get, never from a field name', () => {
    expect(archiveFieldOf({ x_name: { type: 'char' }, x_flag: { type: 'boolean', archive: true } })).toBe('x_flag');
    // a boolean called active or x_active is not the flag unless fields_get says so
    expect(archiveFieldOf({ active: { type: 'boolean' }, x_active: { type: 'boolean', archive: false } })).toBeNull();
    expect(archiveFieldOf({})).toBeNull();
  });

  it('marks a row archived when its flag is false or NULL, and leaves rows that did not carry the flag alone', () => {
    expect(isArchivedRow({ id: 1, x_flag: false }, 'x_flag')).toBe(true);
    expect(isArchivedRow({ id: 1, x_flag: null }, 'x_flag')).toBe(true);
    expect(isArchivedRow({ id: 1, x_flag: true }, 'x_flag')).toBe(false);
    expect(isArchivedRow({ id: 1 }, 'x_flag')).toBe(false);
    expect(isArchivedRow({ id: 1, x_flag: false }, null)).toBe(false);
  });

  it('asks for archived rows only when the toggle is on', () => {
    expect(showArchivedContext(true)).toEqual({ activeTest: false });
    expect(showArchivedContext(false)).toBeUndefined();
  });

  it('adds the flag to a list read once, and not for a model without one', () => {
    expect(readFieldsWithFlag(['x_name'], 'x_flag')).toEqual(['x_name', 'x_flag']);
    expect(readFieldsWithFlag(['x_name', 'x_flag'], 'x_flag')).toEqual(['x_name', 'x_flag']);
    expect(readFieldsWithFlag(['x_name'], null)).toEqual(['x_name']);
  });

  it('writes false to archive and true to unarchive', () => {
    expect(archiveValues('x_flag', true)).toEqual({ x_flag: false });
    expect(archiveValues('x_flag', false)).toEqual({ x_flag: true });
  });

  it('keeps the flag out of a form save payload without touching the other fields', () => {
    const payload = { x_name: 'A', x_flag: true, x_qty: 2 };
    expect(withoutArchiveFlag(payload, 'x_flag')).toEqual({ x_name: 'A', x_qty: 2 });
    expect(payload).toEqual({ x_name: 'A', x_flag: true, x_qty: 2 });
    expect(withoutArchiveFlag(payload, null)).toEqual(payload);
  });
});

describe('request and payload builders', () => {
  const base = { domain: [['x_name', 'ilike', 'a']], fields: ['x_name'], offset: 0, limit: 20, order: 'id desc' };

  it('puts activeTest:false in the list request only when the model archives and the toggle is on', () => {
    expect(listReadBody(base, 'x_flag', true)).toEqual({ ...base, context: { activeTest: false } });
    expect(listReadBody(base, 'x_flag', false)).toEqual(base);
    expect('context' in listReadBody(base, 'x_flag', false)).toBe(false);
    // no flag: a stale true must still not add a context
    expect('context' in listReadBody(base, null, true)).toBe(false);
  });

  it('counts with the same context as the list, so the pager matches the rows', () => {
    expect(listCountBody(base.domain, 'x_flag', true)).toEqual({ domain: base.domain, context: { activeTest: false } });
    expect(listCountBody(base.domain, 'x_flag', false)).toEqual({ domain: base.domain });
    expect('context' in listCountBody(base.domain, null, true)).toBe(false);
  });

  it('never puts the flag in a form write payload, with or without one2many lines', () => {
    const fields = {
      id: { type: 'integer' },
      x_name: { type: 'char' },
      x_flag: { type: 'boolean' },
      x_total: { type: 'float', relatedOrComputed: true },
      x_ref: { type: 'char', readonly: true },
      display_name: { type: 'char' },
      x_line_ids: { type: 'one2many' },
      x_empty_ids: { type: 'one2many' },
    };
    const values = { id: 5, x_name: 'A', x_flag: true, x_total: 9, x_ref: 'R', display_name: 'A' };
    const lines = [{ op: 'create', values: { x_qty: 1 } }];
    const payload = buildFormPayload(fields, values, { x_line_ids: lines, x_empty_ids: [] }, 'x_flag');
    expect(payload).toEqual({ x_name: 'A', x_line_ids: lines });
    expect('x_flag' in payload).toBe(false);
    // a model without a flag keeps every writable field
    expect(buildFormPayload({ x_name: { type: 'char' }, x_flag: { type: 'boolean' } }, { x_name: 'A', x_flag: true }, {}, null))
      .toEqual({ x_name: 'A', x_flag: true });
  });

  it('shows the switch for list and kanban only, and only for a model that archives', () => {
    expect(canToggleArchived('x_flag', 'list')).toBe(true);
    expect(canToggleArchived('x_flag', 'kanban')).toBe(true);
    expect(canToggleArchived('x_flag', 'pivot')).toBe(false);
    expect(canToggleArchived('x_flag', 'graph')).toBe(false);
    expect(canToggleArchived(null, 'list')).toBe(false);
  });

  it('keeps Archive disabled while busy or while the form holds unsaved edits, and says why for the edits', () => {
    const idle = { archiving: false, saving: false, loading: false, buttonRunning: null, unsaved: false };
    expect(archiveButtonState(idle)).toEqual({ disabled: false, hint: null });
    expect(archiveButtonState({ ...idle, unsaved: true })).toEqual({ disabled: true, hint: 'archive.saveFirst' });
    expect(archiveButtonState({ ...idle, archiving: true }).disabled).toBe(true);
    expect(archiveButtonState({ ...idle, saving: true }).disabled).toBe(true);
    expect(archiveButtonState({ ...idle, loading: true }).disabled).toBe(true);
    expect(archiveButtonState({ ...idle, buttonRunning: 'confirm' }).disabled).toBe(true);
  });
});

// The helpers only protect anything when the pages use them. These read the sources, so dropping a call fails here.
describe('pages use the archive helpers', () => {
  const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const list = read('../app/pages/app/[actionXmlId]/index.vue');
  const form = read('../app/pages/app/[actionXmlId]/[id].vue');
  const lines = read('../app/components/record/One2ManyTable.vue');
  const kanban = read('../app/components/views/KanbanView.vue');

  it('list page builds its requests with the context helpers and returns to page 1 on the toggle', () => {
    expect(list).toContain('listReadBody(');
    expect(list).toContain('listCountBody(');
    expect(list).toMatch(/function setShowArchived\(next: boolean\): void \{\s*page\.value = 1;/);
    expect(list).toContain('@update:model-value="setShowArchived"');
    expect(list).toContain('canToggleArchived(archiveField, activeView)');
    // the empty state must treat the toggle as a filter
    expect(list).toMatch(/const narrowed = computed\([^;]*showArchived\.value\);/);
  });

  it('form page builds its write payload through the flag-free builder and guards the button', () => {
    expect(form).toContain('buildFormPayload(');
    expect(form).toContain('archiveButtonState(');
    expect(form).toContain(':disabled="archiveButton.disabled"');
    expect(form).toContain('formDirty.value = true;');
  });

  it('one2many lines never send a child archive flag and show it read-only', () => {
    // every line write goes through this one function
    expect(lines).toMatch(/function writableLineValues[\s\S]*?return withoutArchiveFlag\(/);
    expect(lines).toContain('field === archiveField.value');
    expect(lines.match(/:disabled="cellDisabled\(col\)"/g)?.length).toBe(2);
  });

  it('kanban cards carry the archived mark', () => {
    expect(kanban).toContain('isArchivedRow(row, archiveField.value)');
    expect(kanban).toContain("t('archive.archivedBadge')");
  });
});
