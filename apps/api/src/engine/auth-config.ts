import type { AuthKey } from './auth-store';

export interface AuthKeyRing {
  active: AuthKey;
  rate: AuthKey;
  get(id: string): AuthKey | undefined;
}

/** Optional process configuration. All API replicas serving a tenant must use the same key ring. */
export function loadAuthKeyRing(raw = process.env.SAMUD_AUTH_KEYRING): AuthKeyRing | undefined {
  if (raw === undefined) return undefined;
  // Report a fixed message, including for invalid JSON whose parser error can contain key material.
  const invalid = () => new Error('Invalid SAMUD_AUTH_KEYRING configuration');
  if (raw.length > 8192) throw invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw invalid(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid();
  const { active, rate = active, keys } = parsed as Record<string, unknown>;
  if (Object.keys(parsed).some((key) => !['active', 'rate', 'keys'].includes(key))
    || typeof active !== 'string' || typeof rate !== 'string'
    || !keys || typeof keys !== 'object' || Array.isArray(keys)) throw invalid();
  const entries = Object.entries(keys);
  if (entries.length === 0 || entries.length > 16) throw invalid();
  const ring = new Map<string, AuthKey>();
  for (const [id, value] of entries) {
    if (!id || id.length > 64 || /[^A-Za-z0-9_-]/.test(id)
      || typeof value !== 'string' || value.length !== 43 || /[^A-Za-z0-9_-]/.test(value)) throw invalid();
    const secret = Buffer.from(value, 'base64url');
    if (secret.length !== 32 || secret.toString('base64url') !== value) throw invalid();
    ring.set(id, { id, secret });
  }
  const activeKey = ring.get(active);
  const rateKey = ring.get(rate);
  if (!activeKey || !rateKey) throw invalid();
  return { active: activeKey, rate: rateKey, get: (id) => ring.get(id) };
}


/** Only explicitly configured HTTPS origins can receive invitation links. */
export function loadInviteOrigins(raw = process.env.SAMUD_AUTH_INVITE_ORIGINS): ReadonlyMap<string, string> {
  if (raw === undefined) return new Map();
  const invalid = () => new Error('Invalid SAMUD_AUTH_INVITE_ORIGINS configuration');
  try {
    if (raw.length > 16_384) throw invalid();
    const entries: unknown = JSON.parse(raw);
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw invalid();
    const origins = new Map<string, string>();
    for (const [tenant, value] of Object.entries(entries)) {
      if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(tenant) || tenant.trim() !== tenant || typeof value !== 'string') throw invalid();
      const url = new URL(value);
      if (url.protocol !== 'https:' || (value !== url.origin && value !== url.origin + '/')) throw invalid();
      origins.set(tenant, url.origin);
    }
    return origins;
  } catch {
    throw invalid();
  }
}
