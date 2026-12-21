/**
 * Canonical origin identity for window target checks and frame binding.
 *
 * Normalizes network origins (`http://localhost:5173/` -> `http://localhost:5173`)
 * and strips query/hash from `file:` URLs while keeping opaque `'null'` and `file:`
 * origins distinct from each other and from HTTP(S) origins.
 */
export function canonicalOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null') return 'null';
  if (trimmed === 'file://' || trimmed === 'file:///') return 'file://';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'file:') {
      parsed.search = '';
      parsed.hash = '';
      return parsed.href === 'file:///' ? 'file://' : parsed.href;
    }
    return parsed.origin === 'null' ? trimmed : parsed.origin;
  } catch {
    return trimmed;
  }
}
