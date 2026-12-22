import { afterEach, describe, expect, it, vi } from 'vitest';
import { accessKeyHeaders, isLocked, noteStatus, saveAccessKey, subscribeLocked } from './accessKey';

function stubStorage(): void {
  const store = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
  });
}

afterEach(() => {
  noteStatus('/api/journal', 200);
  vi.unstubAllGlobals();
});

describe('accessKey', () => {
  it('sends the saved key to personal routes only', () => {
    stubStorage();
    expect(accessKeyHeaders('/api/journal?limit=1')).toEqual({});
    saveAccessKey(' secret ');
    expect(accessKeyHeaders('/api/journal?limit=1')).toEqual({ 'x-api-key': 'secret' });
    expect(accessKeyHeaders('/api/airdrops/farms/1')).toEqual({ 'x-api-key': 'secret' });
    expect(accessKeyHeaders('/api/airdrops')).toEqual({});
    expect(accessKeyHeaders('/api/coins')).toEqual({});
  });

  it('survives a browser with storage blocked', () => {
    expect(accessKeyHeaders('/api/journal')).toEqual({});
  });

  it('locks on a 401 from a personal route and unlocks on success', () => {
    const seen = vi.fn();
    const stop = subscribeLocked(seen);
    noteStatus('/api/coins', 401);
    expect(isLocked()).toBe(false);
    noteStatus('/api/journal', 401);
    noteStatus('/api/journal/summary', 401);
    expect(isLocked()).toBe(true);
    noteStatus('/api/journal', 200);
    expect(isLocked()).toBe(false);
    expect(seen).toHaveBeenCalledTimes(2);
    stop();
  });
});
