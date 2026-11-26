/**
 * Redaction helpers. Everything that may end up in logs, diagnostics, API
 * responses or crash output must go through these.
 */
const URL_CREDS = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+)(?::([^/\s@]*))?@/gi;
const KV_SECRETS = /\b(password|passwd|pwd|token|secret|authorization|cookie|key)(["']?\s*[:=]\s*["']?)([^\s"'&,;]+)/gi;
const BEARER = /\b(Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]+/g;

export function redactSecrets(input: string): string {
  return input
    .replace(URL_CREDS, (_m, scheme: string) => `${scheme}***:***@`)
    .replace(BEARER, (_m, kind: string) => `${kind} ***`)
    .replace(KV_SECRETS, (_m, k: string, sep: string) => `${k}${sep}***`);
}

/** Remove user-info from a URL, returning the URL without credentials. */
export function stripUrlCredentials(url: string): string {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return redactSecrets(url);
  }
}

/** Insert credentials into an RTSP/HTTP URL (used only when spawning ffmpeg). */
export function withUrlCredentials(url: string, username?: string, password?: string): string {
  if (!username) return url;
  const u = new URL(url);
  u.username = encodeURIComponent(username);
  u.password = password ? encodeURIComponent(password) : '';
  return u.toString();
}
