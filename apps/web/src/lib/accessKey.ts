/**
 * The key for the personal parts of the API (journal, farms). Typed once by
 * the owner and kept in this browser. Never a NEXT_PUBLIC_ variable: those
 * are baked into the public bundle, where any visitor could read it.
 */
const STORAGE_KEY = 'api-access-key';

const PERSONAL_PATHS = ['/api/journal', '/api/airdrops/farms'];

let locked = false;
const listeners = new Set<() => void>();

/** Sent only where it is needed, so market-data requests stay free of a CORS preflight. */
export function isPersonalPath(path: string): boolean {
  return PERSONAL_PATHS.some((p) => path.startsWith(p));
}

function readKey(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null; // storage blocked, or no window during prerender
  }
}

export function accessKeyHeaders(path: string): Record<string, string> {
  if (!isPersonalPath(path)) return {};
  const key = readKey();
  return key ? { 'x-api-key': key } : {};
}

export function hasStoredKey(): boolean {
  return readKey() !== null;
}

export function saveAccessKey(key: string): void {
  window.localStorage.setItem(STORAGE_KEY, key.trim());
}

/** Called with every response's status: a 401 only ever means a missing or wrong key. */
export function noteStatus(path: string, status: number): void {
  if (!isPersonalPath(path)) return;
  const next = status === 401;
  if (next === locked) return;
  locked = next;
  listeners.forEach((l) => l());
}

export function subscribeLocked(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isLocked(): boolean {
  return locked;
}
