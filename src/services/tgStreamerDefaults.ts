// Single source for the default TGStrm server. Override at build time with VITE_TGSTRM_DEFAULT_URL.
export const DEFAULT_TGSTRM_URL: string = (
  (import.meta.env?.VITE_TGSTRM_DEFAULT_URL as string | undefined)?.trim() || 'https://tgstrm.nbyte.org'
).replace(/\/+$/, '');

export const DEFAULT_TGSTRM_HOST: string = (() => {
  try {
    return new URL(DEFAULT_TGSTRM_URL).hostname;
  } catch {
    return DEFAULT_TGSTRM_URL;
  }
})();

const LEGACY_TGSTRM_HOSTS = new Set([
  'tgstrm.julietmike.net',
  'www.julietmike.net',
  'julietmike.net',
]);

/**
 * Detects legacy direct router port 3033, root domain, or tgstrm.julietmike.net URLs
 * that must be upgraded to tgstrm.nbyte.org
 */
export function isLegacyTgStrmUrl(url?: string): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  const clean = url.trim().toLowerCase();
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(clean) ? clean : `https://${clean}`;
    const parsed = new URL(withScheme);
    if (parsed.port === '3033') return true;
    return LEGACY_TGSTRM_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Normalizes TGStrm microservice endpoint URL, strictly enforcing canonical HTTPS domain over legacy router URLs.
 */
export function normalizeTgStrmUrl(url?: string): string {
  if (!url || typeof url !== 'string' || !url.trim() || isLegacyTgStrmUrl(url)) {
    return DEFAULT_TGSTRM_URL;
  }
  return url.trim().replace(/\/+$/, '');
}
