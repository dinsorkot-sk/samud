import { loadAuthKeyRing } from '../src/engine/auth-config';
import { describe, expect, it } from 'vitest';
import {
  authDigest, generateAuthSecret, openAuthValue, sealAuthValue, type AuthKey,
} from '../src/engine/auth-store';
import { encodeTotpSeed, generateTotp, generateTotpSeed, matchTotpStep } from '../src/engine/auth-totp';

const seeds = {
  sha1: Buffer.from('12345678901234567890'),
  sha256: Buffer.from('12345678901234567890123456789012'),
  sha512: Buffer.from('1234567890123456789012345678901234567890123456789012345678901234'),
};

describe('staged Authenticator utilities', () => {
  it.each([
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ])('matches RFC 6238 Appendix B at Unix time %s', (seconds, sha1, sha256, sha512) => {
    for (const algorithm of ['sha1', 'sha256', 'sha512'] as const) {
      expect(generateTotp(seeds[algorithm], seconds * 1000, 8, algorithm)).toBe({ sha1, sha256, sha512 }[algorithm]);
    }
  });

  it('accepts exactly six digits and at most one adjacent time step', () => {
    const current = 120_000;
    for (const acceptedOffset of [-30_000, 0, 30_000]) {
      const codeTime = current + acceptedOffset;
      expect(matchTotpStep(seeds.sha1, generateTotp(seeds.sha1, codeTime), current)).toBe(codeTime / 30_000);
    }
    const nextTwo = generateTotp(seeds.sha1, current + 60_000);
    expect(matchTotpStep(seeds.sha1, nextTwo, current + 29_999)).toBeNull();
    expect(matchTotpStep(seeds.sha1, nextTwo, current + 30_000)).toBe(6);
    expect(matchTotpStep(seeds.sha1, generateTotp(seeds.sha1, 60_000), current)).toBeNull();
    expect(matchTotpStep(seeds.sha1, '123456\n', current)).toBeNull();
    expect(matchTotpStep(seeds.sha1, '12345678', current)).toBeNull();
    expect(matchTotpStep(seeds.sha1, generateTotp(seeds.sha1, 0), 0)).toBe(0);
    expect(() => generateTotp(seeds.sha1, -1)).toThrow(RangeError);
    expect(encodeTotpSeed(seeds.sha1)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(encodeTotpSeed(generateTotpSeed())).toMatch(/^[A-Z2-7]{32}$/);
  });

  it('separates digests by tenant, purpose and key ID', () => {
    const key: AuthKey = { id: 'alpha', secret: Buffer.alloc(32, 1) };
    const secret = generateAuthSecret();
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const digest = authDigest(key, 'tenant1', 'login-challenge', secret);
    expect(digest).toHaveLength(32);
    expect(authDigest(key, 'tenant1', 'login-challenge', secret)).toEqual(digest);
    expect(authDigest(key, 'tenant2', 'login-challenge', secret)).not.toEqual(digest);
    expect(authDigest(key, 'tenant1', 'recovery-code', secret)).not.toEqual(digest);
    expect(authDigest({ ...key, id: 'beta' }, 'tenant1', 'login-challenge', secret)).not.toEqual(digest);
  });

  it('authenticates ciphertext and binds it to its tenant, purpose, key ID and subject', () => {
    const key: AuthKey = { id: 'alpha', secret: Buffer.alloc(32, 2) };
    const seed = generateTotpSeed();
    const envelope = sealAuthValue(key, 'tenant1', 'totp-seed', 'user1:generation1', seed);
    expect(envelope).toHaveLength(48);
    expect(envelope.includes(seed)).toBe(false);
    expect(sealAuthValue(key, 'tenant1', 'totp-seed', 'user1:generation1', seed)).not.toEqual(envelope);
    expect(openAuthValue(key, 'tenant1', 'totp-seed', 'user1:generation1', envelope)).toEqual(seed);
    expect(() => openAuthValue({ ...key, id: 'beta' }, 'tenant1', 'totp-seed', 'user1:generation1', envelope)).toThrow();
    expect(() => openAuthValue(key, 'tenant2', 'totp-seed', 'user1:generation1', envelope)).toThrow();
    expect(() => openAuthValue(key, 'tenant1', 'totp-enrollment', 'user1:generation1', envelope)).toThrow();
    expect(() => openAuthValue(key, 'tenant1', 'totp-seed', 'user1:generation2', envelope)).toThrow();
    const damaged = Buffer.from(envelope);
    damaged[damaged.length - 1] ^= 1;
    expect(() => openAuthValue(key, 'tenant1', 'totp-seed', 'user1:generation1', damaged)).toThrow();
  });
});

it('loads active and retained key IDs without including bad configuration in errors', () => {
  const previous = Buffer.alloc(32, 2).toString('base64url');
  const active = Buffer.alloc(32, 3).toString('base64url');
  const ring = loadAuthKeyRing(JSON.stringify({ active: 'active', rate: 'previous', keys: { previous, active } }));
  expect(ring?.active.id).toBe('active');
  expect(ring?.rate.id).toBe('previous');
  expect(ring?.get('missing')).toBeUndefined();
  expect(() => loadAuthKeyRing('{ "invalid-synthetic-value')).toThrow(/^Invalid SAMUD_AUTH_KEYRING configuration$/);
});
