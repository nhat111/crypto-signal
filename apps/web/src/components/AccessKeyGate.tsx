'use client';

import { useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import { hasStoredKey, isLocked, saveAccessKey, subscribeLocked } from '@/lib/accessKey';

/** Shows its children until the API asks for a key, then the form to enter one. */
export function AccessKeyGate({ children }: { children: ReactNode }) {
  const locked = useSyncExternalStore(subscribeLocked, isLocked, () => false);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);

  if (!locked) return <>{children}</>;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    try {
      saveAccessKey(value);
    } catch {
      setError('Trình duyệt đang chặn lưu dữ liệu nên không giữ được khóa.');
      return;
    }
    // A reload is the simplest way to restart every poll with the key.
    window.location.reload();
  };

  return (
    <form onSubmit={onSubmit} className="mx-auto max-w-md space-y-3 rounded-lg border border-slate-700 bg-slate-900/40 px-6 py-8">
      <p className="text-sm font-medium text-slate-200">Phần này cần khóa truy cập</p>
      <p className="text-xs text-slate-500">
        Nhật ký lệnh và farm là dữ liệu riêng. Nhập giá trị API_ACCESS_KEY đã đặt trên server; khóa chỉ lưu trong trình
        duyệt này.
      </p>
      {hasStoredKey() && <p className="text-xs text-red-300">Khóa đang lưu không đúng, nhập lại.</p>}
      <input
        type="password"
        aria-label="Khóa truy cập"
        autoComplete="current-password"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="min-h-[40px] w-full rounded-md border border-slate-700 bg-slate-950 px-3 text-sm text-slate-100"
      />
      {error && <p className="text-xs text-red-300">{error}</p>}
      <button
        type="submit"
        disabled={value.trim() === ''}
        className="min-h-[40px] w-full rounded-md bg-sky-600 px-3 text-sm font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
      >
        Mở khóa
      </button>
    </form>
  );
}
