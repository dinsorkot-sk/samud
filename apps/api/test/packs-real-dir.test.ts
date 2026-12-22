import 'reflect-metadata';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ValidationError } from '@samud/engine';
import { describe, expect, it } from 'vitest';
import { PacksService } from '../src/engine/packs.service';

const shipped = readdirSync(join(__dirname, '..', 'packs')).filter((f) => f.endsWith('.json'));

describe('PacksService reading the real packs directory', () => {
  it('lists exactly the shipped *.json packs (none when only the README is present)', async () => {
    expect(await new PacksService().list()).toHaveLength(shipped.length);
  });

  it('rejects an unknown or malformed pack name with a ValidationError', async () => {
    await expect(new PacksService().load('no_such_pack')).rejects.toThrow(ValidationError);
    await expect(new PacksService().load('../etc')).rejects.toThrow(ValidationError);
  });
});
