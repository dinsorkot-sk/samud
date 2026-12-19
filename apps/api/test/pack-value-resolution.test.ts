import { describe, expect, it, vi } from 'vitest';
import { resolvePackValue } from '../src/engine/packs.service';

const path = 'seed.values.suffix';
const resolve = (value: unknown) => resolvePackValue(value, path, { company: 3 },
  async () => 7, async () => 11);

describe('starter pack value resolution', () => {
  it('joins literal and resolved parts in order', async () => {
    await expect(resolve({ $concat: ['/C', { $param: 'company' }, '/B00000'] })).resolves.toBe('/C3/B00000');
    await expect(resolve({ $concat: [{ $ref: 'pack.record' }, '-', { $concat: [{ $search: {} }, '.5'] }] }))
      .resolves.toBe('7-11.5');
    await expect(resolve({ $concat: [] })).resolves.toBe('');
  });

  it('keeps strings literal and leaves JSON serialization unchanged', async () => {
    const suffix = '${company}%(year)s';
    await expect(resolve({ $concat: [suffix, -0.5] })).resolves.toBe('${company}%(year)s-0.5');
    await expect(resolve({ $jsonText: [{ $param: 'company' }, 'B00000'] })).resolves.toBe('[3,"B00000"]');
  });

  it('resolves $caller to the applying user and refuses it where no caller exists', async () => {
    await expect(resolvePackValue({ $caller: 'uid' }, path, {}, async () => 7, async () => 11, 42)).resolves.toBe(42);
    await expect(resolve({ $caller: 'uid' })).rejects.toThrow('seed.values.suffix: $caller is not available here');
    await expect(resolvePackValue({ $caller: 'login' }, path, {}, async () => 7, async () => 11, 42)).rejects.toThrow('$caller supports only "uid"');
  });

  it('rejects a non-array operand', async () => {
    await expect(resolve({ $concat: '/C3' })).rejects.toThrow('seed.values.suffix: $concat needs a list of parts');
  });

  it.each([null, true, [], { text: 'part' }, Number.POSITIVE_INFINITY, Number.NaN].map((part) => ({ part })))(
    'rejects the invalid part $part', async ({ part }) => {
      await expect(resolve({ $concat: ['ok', part] })).rejects.toThrow(
        'seed.values.suffix.$concat[1]: $concat parts must resolve to strings or finite numbers',
      );
    },
  );

  it('propagates unresolved parameter errors without resolving subsequent parts', async () => {
    const ref = vi.fn(async () => 7);
    await expect(resolvePackValue({ $concat: [{ $param: 'missing' }, { $ref: 'pack.record' }] }, path, {},
      ref, async () => 11)).rejects.toThrow("seed.values.suffix.$concat[0]: unknown parameter 'missing'");
    expect(ref).not.toHaveBeenCalled();
  });
});
