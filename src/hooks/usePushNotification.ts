import { useState, useEffect, useCallback } from 'react';
import { showToast } from '../components/ui/Toast';

type PushState = 'loading' | 'unsupported' | 'denied' | 'on' | 'off';

export function usePushNotification(isLoggedIn: boolean) {
  const [state, setState] = useState<PushState>('loading');

  useEffect(() => {
    if (!isLoggedIn) { setState('off'); return; }
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      setState('unsupported');
      return;
    }
    checkStatus().then(setState);
  }, [isLoggedIn]);

  const toggle = useCallback(async () => {
    if (state === 'unsupported' || state === 'loading') return;

    if (state === 'on') {
      // 구독 해제
      try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          const res = await fetch('/api/push/unsubscribe', {
            method: 'POST', credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint: sub.endpoint }),
          });
          if (!res.ok) throw new Error('unsubscribe failed');
          await sub.unsubscribe();
        }
        setState('off');
      } catch {
        showToast('알림을 끄지 못했어요');
      }
    } else {
      // 구독
      try {
        const reg = await navigator.serviceWorker.register('/sw.js');
        const keyRes = await fetch('/api/push/vapid-key');
        if (!keyRes.ok) throw new Error('vapid failed');
        const { key } = await keyRes.json();
        if (!key) {
          showToast('알림 설정을 불러오지 못했어요');
          return;
        }

        const permission = await Notification.requestPermission();
        if (permission !== 'granted') { setState('denied'); return; }

        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(key) as BufferSource,
        });

        const subRes = await fetch('/api/push/subscribe', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            endpoint: sub.endpoint,
            keys: {
              p256dh: arrayBufferToBase64(sub.getKey('p256dh')!),
              auth: arrayBufferToBase64(sub.getKey('auth')!),
            },
          }),
        });
        if (!subRes.ok) throw new Error('subscribe failed');
        setState('on');
      } catch {
        showToast('알림을 켜지 못했어요');
      }
    }
  }, [state]);

  return { pushState: state, togglePush: toggle };
}

async function checkStatus(): Promise<PushState> {
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    return sub ? 'on' : 'off';
  } catch {
    return 'off';
  }
}

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = '='.repeat((4 - base64.length % 4) % 4);
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
