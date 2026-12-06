import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

export interface AppToastItem {
  id: number;
  message: string;
  variant: 'error' | 'info';
}

type Listener = (toast: AppToastItem | null) => void;

const listeners = new Set<Listener>();
let seq = 0;
let dismissTimer: ReturnType<typeof setTimeout> | null = null;

export function showToast(message: string, variant: 'error' | 'info' = 'error') {
  const item: AppToastItem = { id: ++seq, message, variant };
  if (dismissTimer) clearTimeout(dismissTimer);
  listeners.forEach(fn => fn(item));
  dismissTimer = setTimeout(() => {
    dismissTimer = null;
    listeners.forEach(fn => fn(null));
  }, 3200);
}

export function clearToast() {
  if (dismissTimer) {
    clearTimeout(dismissTimer);
    dismissTimer = null;
  }
  listeners.forEach(fn => fn(null));
}

export function ToastHost() {
  const [toast, setToast] = useState<AppToastItem | null>(null);

  useEffect(() => {
    listeners.add(setToast);
    return () => {
      listeners.delete(setToast);
    };
  }, []);

  if (!toast || typeof document === 'undefined') return null;

  return createPortal(
    <div className="app-toast-wrap" role="status" aria-live="polite">
      <button
        type="button"
        key={toast.id}
        className={`app-toast ${toast.variant === 'error' ? 'app-toast-error' : ''}`}
        onClick={clearToast}
      >
        {toast.variant === 'error' && (
          <svg className="app-toast-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9.5" />
            <path d="M12 7.5v5.5M12 16.5h.01" />
          </svg>
        )}
        <span>{toast.message}</span>
      </button>
    </div>,
    document.body,
  );
}
