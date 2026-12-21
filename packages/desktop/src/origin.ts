/** Strict page-target origin and file-URL matching for desktop windows. */

/** Canonical network origin for http(s) only; blob:, data:, file: and opaque origins are not network origins. */
export function networkOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** Canonical file URL with search and hash removed, or null for any other scheme. */
export function fileUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'file:') return null;
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return null;
  }
}
