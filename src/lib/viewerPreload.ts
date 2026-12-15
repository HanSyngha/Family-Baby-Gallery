import type HlsType from 'hls.js';
import { api } from '../api';

// 화면 실제 픽셀 폭에 맞춰 고해상도 파생본 크기 결정.
// 360~412px 폰(DPR 2~3 → 720~1236px)은 1280px로 충분하며 2048px 대비 용량 ~2.5배 감소·즉석 생성 ~40% 단축.
// 태블릿(768px DPR 2)·데스크톱/TV(1280px+)는 2048px.
export function getViewerHighResWidth(): 1280 | 2048 {
  if (typeof window === 'undefined') return 1280;
  const needPx = window.innerWidth * Math.min(window.devicePixelRatio || 1, 3);
  return needPx > 1280 ? 2048 : 1280;
}

// 그리드에서 이미 로드된 썸네일 URL을 메모리에만 잠깐 기억(localStorage/SW 저장 없음).
// 뷰어를 열 때 같은 URL을 블러 없이 즉시 보여 줘 추가 요청 없이 0ms 표시.
const MAX_THUMB_ENTRIES = 600;
const loadedThumbs = new Map<number, string>();

export function rememberLoadedThumb(id: number, url: string | undefined): void {
  if (!url) return;
  if (loadedThumbs.size >= MAX_THUMB_ENTRIES && !loadedThumbs.has(id)) {
    const oldest = loadedThumbs.keys().next().value;
    if (oldest !== undefined) loadedThumbs.delete(oldest);
  }
  loadedThumbs.set(id, url);
}

export function getLoadedThumb(id: number): string | undefined {
  return loadedThumbs.get(id);
}

// hls.js 동적 import 캐시 (초기 번들에서 분리, 영상 열거나 유휴 시 1회만 로드)
let hlsPromise: Promise<typeof HlsType> | null = null;
export function loadHls(): Promise<typeof HlsType> {
  if (!hlsPromise) {
    hlsPromise = import('hls.js').then(m => m.default);
  }
  return hlsPromise;
}

// 터치/클릭 직전(pointerdown) 선요청: 클릭 확정까지 80~180ms 여유를 먼저 활용한다.
const prefetchedIds = new Map<number, number>();

export function prefetchMediaOnIntent(item: { id: number; filename?: string; type: string }): void {
  const now = Date.now();
  const prev = prefetchedIds.get(item.id);
  if (prev && now - prev < 15_000) return;
  if (prefetchedIds.size > 100) prefetchedIds.clear();
  prefetchedIds.set(item.id, now);

  if (item.type === 'video') {
    void loadHls();
    const hlsUrl = api.hlsUrl(item.id);
    const baseDir = hlsUrl.slice(0, hlsUrl.lastIndexOf('/') + 1);
    fetch(hlsUrl, { credentials: 'include' })
      .then(r => (r.ok ? r.text() : ''))
      .then(txt => {
        if (!txt) return;
        const initM = txt.match(/URI="([^"]+)"/);
        if (initM?.[1]) {
          void fetch(baseDir + initM[1], { credentials: 'include' }).catch(() => {});
        }
        const segLine = txt.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'));
        if (segLine) {
          void fetch(baseDir + segLine, { credentials: 'include' }).catch(() => {});
        }
      })
      .catch(() => {});
  } else {
    const img = new Image();
    img.src = api.thumbUrl(item.id, item.filename, getViewerHighResWidth());
  }
}
