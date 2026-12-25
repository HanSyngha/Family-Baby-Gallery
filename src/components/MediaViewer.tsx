import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo, type ReactNode } from 'react';
import type HlsType from 'hls.js';
import { guardFastSeek } from '../lib/hlsFastSeek';
import { api, type GalleryEvent, type MediaItem, type NoteInfo, type User } from '../api';
import { getViewerHighResWidth, getLoadedThumb, loadHls } from '../lib/viewerPreload';
import { useBackClose } from '../hooks/useBackClose';
import Comments from './Comments';
import NoteSheet from './NoteSheet';
import { avatarColor, avatarInitial } from './avatar';
import Icon from './ui/Icon';
import { showToast } from './ui/Toast';
import {
  calcLikeFaceImgStyle,
  isLikeFaceDisabled,
  markLikeFaceFailed,
  prepareNextLikeFace,
  takeReadyLikeFace,
  waitLikeFace,
  type LoadedLikeFace,
} from '../likeFace';
import styles from './MediaViewer.module.css';

interface Props {
  items: MediaItem[];
  index: number;
  user: User;
  onClose: () => void;
  onNavigate: (index: number) => void;
  onDelete: (id: number) => void | Promise<void>;
  onGone?: (id: number) => void;   // 서버에 더는 없는 사진(다른 기기에서 지움)
  onLikeToggle: (id: number, liked: boolean) => void;
  onFavoriteToggle: (id: number, favorited: boolean) => void;
  onDateChange: (id: number, createdAt: string) => void | Promise<void>;
  onCommentCountChange?: (id: number, count: number) => void;
  onNoteChange?: (id: number, hasNote: boolean) => void;
  initialSlideshow?: boolean;
  hasMore?: boolean;
  onLoadMore?: () => void;
  events?: GalleryEvent[];
}

type SheetKind = null | 'comments' | 'more' | 'share' | 'note';
type SwipeHintMode = null | 'intro' | 'full';

interface HeartBurst {
  id: number;
  x: number;
  y: number;
}

interface LikeFaceOverlay {
  itemId: number;
  seq: number;
  loaded: LoadedLikeFace;
  phase: 'in' | 'out';
}

interface LikeFaceBurst {
  id: number;
  x: number;
  y: number;
  loaded: LoadedLikeFace;
  phase: 'in' | 'out';
}

interface LikeHintState {
  itemId: number;
  loaded: LoadedLikeFace;
}

interface CommentHintState {
  itemId: number;
  loaded: LoadedLikeFace | null;
}

const WINDOW = 1;
const RENDER_RADIUS = 3;
// 브라우저 scrollHeight·float32 한계(~16M~33M px)를 넘지 않도록 트랙은 최대 2001칸 가상 창으로 매핑
const WINDOW_HALF = 1000;
const WINDOW_SPAN = WINDOW_HALF * 2;
const WINDOW_REBASE_MARGIN = 200;
const WINDOW_IMMEDIATE_MARGIN = 10;
const SLIDESHOW_MS = 4000;
// 받기 실패 때 자동으로 다시 시도하는 간격
const PHOTO_RETRY_MS = [1000, 3000];
const HLS_RETRY_MS = [500, 1500];
const SWIPE_HINT_INTRO_DELAY_MS = 800;
const SWIPE_HINT_INTRO_DURATION_MS = 2500;
const SWIPE_HINT_PHOTO_DELAY_MS = 20_000;
const SWIPE_HINT_DURATION_MS = 3600;
const COMMENT_SPARKLE_MS = 2100;
const LIKE_FACE_HOLD_MS = 1480;
const LIKE_FACE_EXIT_MS = 280;
const LIKE_HINT_MS = 3200;

function calcWindowStart(center: number, total: number): number {
  if (total <= WINDOW_SPAN + 1) return 0;
  return Math.max(0, Math.min(center - WINDOW_HALF, total - 1 - WINDOW_SPAN));
}

function getTrackHeight(track: HTMLElement): number {
  const parsed = parseFloat(getComputedStyle(track).height);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return track.clientHeight;
}

// 이번 페이지 실행(메모리) 동안의 넘김 안내·댓글 반짝임·좋아요 얼굴 안내 누적 상태 — 새로고침 시 초기화
let sessionNavigated = false;
let sessionLastHintItemId: number | null = null;
let sessionIntroHintDone = false;
const sessionCommentSeenIds = new Set<number>();
let sessionSparklePendingId: number | null = null;
let sessionLikeHintPending: { itemId: number; loaded: LoadedLikeFace } | null = null;
let sessionCommentHintPending: CommentHintState | null = null;

function isDesktopInput(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  if (window.innerWidth < 1024) return false;
  if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) return true;
  return !window.matchMedia('(pointer: coarse)').matches;
}

function formatDateTime(item: MediaItem): string {
  const raw = item.createdAt || '';
  if (raw.length < 10) return '';
  const date = raw.slice(2, 10).replace(/-/g, '.');
  const timeMatch = raw.match(/[T ](\d{2}:\d{2})/);
  return timeMatch ? `${date} ${timeMatch[1]}` : date;
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function isEditableEvent(e: KeyboardEvent): boolean {
  if (e.isComposing || e.keyCode === 229) return true;
  const target = e.target as HTMLElement | null;
  if (!target) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (target.closest?.('[contenteditable="true"], [contenteditable=""]')) return true;
  return false;
}

function PhotoSlide({
  item,
  active,
  canLoadHighRes,
  onReady,
  onSingleTap,
  onDoubleTap,
  onZoomChange,
}: {
  item: MediaItem;
  active: boolean;
  canLoadHighRes: boolean;
  onReady?: () => void;
  onSingleTap: () => void;
  onDoubleTap: (x: number, y: number) => void;
  onZoomChange: (zoomed: boolean) => void;
}) {
  const [thumbLoaded, setThumbLoaded] = useState(false);
  const [fullLoaded, setFullLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [autoRetry, setAutoRetry] = useState(0);
  const autoRetryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const stageRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const transformRef = useRef({ scale: 1, x: 0, y: 0 });
  const zoomedRef = useRef(false);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTouchEndRef = useRef(0);

  const onSingleTapRef = useRef(onSingleTap);
  onSingleTapRef.current = onSingleTap;
  const onDoubleTapRef = useRef(onDoubleTap);
  onDoubleTapRef.current = onDoubleTap;
  const onZoomChangeRef = useRef(onZoomChange);
  onZoomChangeRef.current = onZoomChange;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  const highWidth = useMemo(() => getViewerHighResWidth(), []);
  const thumbUrl = useMemo(() => getLoadedThumb(item.id) || api.thumbUrl(item.id, item.filename), [item.id, item.filename]);
  const fullBase = api.thumbUrl(item.id, item.filename, highWidth);
  const attempt = retryCount * (PHOTO_RETRY_MS.length + 1) + autoRetry;
  const fullUrl = attempt > 0 ? `${fullBase}&retry=${attempt}` : fullBase;
  const shouldLoadFull = active || canLoadHighRes;

  useEffect(() => {
    setThumbLoaded(false);
    setFullLoaded(false);
    setFailed(false);
    setAutoRetry(0);
    return () => clearTimeout(autoRetryTimerRef.current);
  }, [item.id, retryCount]);

  const handleFullError = () => {
    if (autoRetry < PHOTO_RETRY_MS.length) {
      clearTimeout(autoRetryTimerRef.current);
      autoRetryTimerRef.current = setTimeout(() => setAutoRetry(n => n + 1), PHOTO_RETRY_MS[autoRetry]);
      return;
    }
    setFailed(true);
    if (active) onReadyRef.current?.();
  };

  useEffect(() => {
    if (active && (fullLoaded || failed)) onReadyRef.current?.();
  }, [active, fullLoaded, failed]);

  const applyTransform = useCallback((scale: number, x: number, y: number, animate: boolean) => {
    transformRef.current = { scale, x, y };
    const el = surfaceRef.current;
    if (!el) return;
    el.style.transition = animate ? 'transform 200ms cubic-bezier(0.16, 1, 0.3, 1)' : 'none';
    el.style.transform = scale === 1 && x === 0 && y === 0 ? '' : `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
  }, []);

  const setZoomed = useCallback((next: boolean) => {
    if (zoomedRef.current !== next) {
      zoomedRef.current = next;
      onZoomChangeRef.current(next);
    }
  }, []);

  useEffect(() => {
    if (!active) {
      applyTransform(1, 0, 0, false);
      setZoomed(false);
    }
  }, [active, applyTransform, setZoomed]);

  useEffect(() => {
    return () => {
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
    };
  }, []);

  const registerTap = useCallback((clientX: number, clientY: number) => {
    const now = Date.now();
    const prev = lastTapRef.current;
    if (prev && now - prev.time < 260 && Math.hypot(clientX - prev.x, clientY - prev.y) < 48) {
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current);
        singleTapTimerRef.current = null;
      }
      lastTapRef.current = null;
      onDoubleTapRef.current(clientX, clientY);
      return;
    }
    lastTapRef.current = { time: now, x: clientX, y: clientY };
    if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
    singleTapTimerRef.current = setTimeout(() => {
      singleTapTimerRef.current = null;
      onSingleTapRef.current();
    }, 230);
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    let mode: 'none' | 'tap' | 'pan' | 'pinch' = 'none';
    let tapStart = { x: 0, y: 0 };
    let panStart = { cx: 0, cy: 0, x: 0, y: 0 };
    let pinchStart = { dist: 1, scale: 1, midX: 0, midY: 0, x: 0, y: 0 };
    let moved = false;

    const clampPan = (scale: number, x: number, y: number) => {
      const rect = stage.getBoundingClientRect();
      const maxX = Math.max(0, (rect.width * (scale - 1)) / 2);
      const maxY = Math.max(0, (rect.height * (scale - 1)) / 2);
      return {
        x: Math.max(-maxX, Math.min(maxX, x)),
        y: Math.max(-maxY, Math.min(maxY, y)),
      };
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        const t1 = e.touches[0];
        const t2 = e.touches[1];
        const rect = stage.getBoundingClientRect();
        const dist = Math.max(1, Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY));
        pinchStart = {
          dist,
          scale: transformRef.current.scale,
          midX: (t1.clientX + t2.clientX) / 2 - rect.left - rect.width / 2,
          midY: (t1.clientY + t2.clientY) / 2 - rect.top - rect.height / 2,
          x: transformRef.current.x,
          y: transformRef.current.y,
        };
        mode = 'pinch';
        moved = true;
        setZoomed(true);
      } else if (e.touches.length === 1) {
        const t = e.touches[0];
        moved = false;
        if (transformRef.current.scale > 1.02) {
          mode = 'pan';
          panStart = { cx: t.clientX, cy: t.clientY, x: transformRef.current.x, y: transformRef.current.y };
        } else {
          mode = 'tap';
          tapStart = { x: t.clientX, y: t.clientY };
        }
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (mode === 'pinch' && e.touches.length === 2) {
        e.preventDefault();
        const t1 = e.touches[0];
        const t2 = e.touches[1];
        const rect = stage.getBoundingClientRect();
        const dist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
        const rawScale = pinchStart.scale * (dist / pinchStart.dist);
        const nextScale = Math.max(0.85, Math.min(4.5, rawScale));
        const midX = (t1.clientX + t2.clientX) / 2 - rect.left - rect.width / 2;
        const midY = (t1.clientY + t2.clientY) / 2 - rect.top - rect.height / 2;
        const ratio = nextScale / pinchStart.scale;
        const nextX = midX - (pinchStart.midX - pinchStart.x) * ratio;
        const nextY = midY - (pinchStart.midY - pinchStart.y) * ratio;
        applyTransform(nextScale, nextX, nextY, false);
      } else if (mode === 'pan' && e.touches.length === 1) {
        e.preventDefault();
        const t = e.touches[0];
        const dx = t.clientX - panStart.cx;
        const dy = t.clientY - panStart.cy;
        if (Math.hypot(dx, dy) > 8) moved = true;
        const clamped = clampPan(transformRef.current.scale, panStart.x + dx, panStart.y + dy);
        applyTransform(transformRef.current.scale, clamped.x, clamped.y, false);
      } else if (mode === 'tap' && e.touches.length === 1) {
        const t = e.touches[0];
        if (Math.hypot(t.clientX - tapStart.x, t.clientY - tapStart.y) > 10) moved = true;
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      lastTouchEndRef.current = Date.now();
      if (mode === 'pinch') {
        if (e.touches.length === 1 && transformRef.current.scale > 1.12) {
          const t = e.touches[0];
          const clampedScale = Math.min(4, transformRef.current.scale);
          const clamped = clampPan(clampedScale, transformRef.current.x, transformRef.current.y);
          applyTransform(clampedScale, clamped.x, clamped.y, false);
          mode = 'pan';
          panStart = { cx: t.clientX, cy: t.clientY, x: clamped.x, y: clamped.y };
          return;
        }
        if (e.touches.length === 0) {
          const cur = transformRef.current;
          if (cur.scale <= 1.12) {
            applyTransform(1, 0, 0, true);
            setZoomed(false);
          } else {
            const clampedScale = Math.min(4, cur.scale);
            const clamped = clampPan(clampedScale, cur.x, cur.y);
            applyTransform(clampedScale, clamped.x, clamped.y, true);
            setZoomed(true);
          }
          mode = 'none';
        }
        return;
      }

      if (e.touches.length === 0) {
        if ((mode === 'tap' || mode === 'pan') && !moved) {
          const t = e.changedTouches[0];
          if (t) registerTap(t.clientX, t.clientY);
        }
        mode = 'none';
      }
    };

    stage.addEventListener('touchstart', onTouchStart, { passive: true });
    stage.addEventListener('touchmove', onTouchMove, { passive: false });
    stage.addEventListener('touchend', onTouchEnd, { passive: true });
    stage.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      stage.removeEventListener('touchstart', onTouchStart);
      stage.removeEventListener('touchmove', onTouchMove);
      stage.removeEventListener('touchend', onTouchEnd);
      stage.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [applyTransform, registerTap, setZoomed]);

  const handleClick = (e: React.MouseEvent) => {
    if (Date.now() - lastTouchEndRef.current < 500) return;
    registerTap(e.clientX, e.clientY);
  };

  return (
    <div className={styles.photoStage} ref={stageRef} onClick={handleClick}>
      {!thumbLoaded && !fullLoaded && !failed && <div className={styles.mediaSkeleton} />}
      <div className={styles.zoomSurface} ref={surfaceRef}>
        {!failed && (
          <img
            src={thumbUrl}
            alt=""
            className={`${styles.photoBlur} ${fullLoaded ? styles.photoBlurDone : ''}`}
            onLoad={() => setThumbLoaded(true)}
            draggable={false}
          />
        )}
        {!failed && shouldLoadFull && (
          <img
            src={fullUrl}
            alt={item.originalName || ''}
            fetchPriority={active ? 'high' : 'low'}
            decoding="async"
            className={`${styles.photoImg} ${fullLoaded ? styles.photoReady : ''}`}
            onLoad={() => { setFullLoaded(true); if (active) onReadyRef.current?.(); }}
            onError={handleFullError}
            draggable={false}
          />
        )}
      </div>
      {failed && (
        <div className={styles.mediaError} onClick={e => e.stopPropagation()}>
          <span>불러오지 못했어요</span>
          <button type="button" className={styles.retryBtn} onClick={() => { setAutoRetry(0); setRetryCount(c => c + 1); }}>
            다시 시도
          </button>
        </div>
      )}
    </div>
  );
}

function VideoSlide({
  item,
  active,
  canPreload,
  onReady,
  muted,
  paused,
  loop,
  onEnded,
  onCycleEnd,
  onTime,
  onAutoplayMuted,
  onSingleTap,
  onDoubleTap,
  onVideoEl,
}: {
  item: MediaItem;
  active: boolean;
  canPreload: boolean;
  onReady?: () => void;
  muted: boolean;
  paused: boolean;
  loop: boolean;
  onEnded?: () => void;
  onCycleEnd?: () => void;
  onTime?: (current: number, duration: number) => void;
  onAutoplayMuted: () => void;
  onSingleTap: () => void;
  onDoubleTap: (x: number, y: number) => void;
  onVideoEl?: (el: HTMLVideoElement | null) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<HlsType | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  const activeRef = useRef(active);
  activeRef.current = active;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const onAutoplayMutedRef = useRef(onAutoplayMuted);
  onAutoplayMutedRef.current = onAutoplayMuted;
  const onCycleEndRef = useRef(onCycleEnd);
  onCycleEndRef.current = onCycleEnd;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const prevTimeRef = useRef(0);
  // 안 보이는 동안 재생 준비에 실패한 이웃 — 현재 장이 되면 처음부터 다시 시도한다
  const retryWhenActiveRef = useRef(false);
  const shouldLoad = active || canPreload;
  const posterUrl = useMemo(() => getLoadedThumb(item.id) || api.thumbUrl(item.id, item.filename, 640), [item.id, item.filename]);

  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    prevTimeRef.current = 0;
  }, [item.id, active, retryCount]);

  useEffect(() => {
    if (active) {
      onVideoEl?.(videoRef.current);
      if (hlsRef.current) hlsRef.current.config.maxBufferLength = 20;
      if ((videoRef.current && videoRef.current.readyState >= 3) || failed) onReadyRef.current?.();
    }
    return () => {
      if (active) onVideoEl?.(null);
    };
  }, [active, onVideoEl, retryCount, failed]);

  useEffect(() => {
    return () => {
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !shouldLoad) return;

    let hls: HlsType | null = null;
    let usingFallback = false;
    let cancelled = false;
    let networkTries = 0;
    let mediaRecovered = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let stopSeekGuard: (() => void) | undefined;
    retryWhenActiveRef.current = false;
    setLoading(true);
    setFailed(false);

    const hlsUrl = api.hlsUrl(item.id);
    const fallbackUrl = api.fileUrl(item.id, item.filename);

    const playIfActive = () => {
      if (cancelled || !activeRef.current || pausedRef.current) return;
      video.muted = mutedRef.current;
      const p = video.play();
      if (p && typeof p.catch === 'function') {
        p.catch((err: unknown) => {
          // 영상을 붙이는 중 취소된 재생(AbortError)은 소리가 막힌 게 아니다 — 음소거로 바꾸지 않는다
          if ((err as Error)?.name !== 'NotAllowedError') return;
          if (cancelled || !activeRef.current || pausedRef.current) return;
          if (!video.muted) {
            video.muted = true;
            onAutoplayMutedRef.current();
            video.play().catch(() => {});
          }
        });
      }
    };

    const useFallback = () => {
      if (cancelled) return;
      // 안 보이는 이웃 영상은 무거운 원본을 받지 않는다
      if (!activeRef.current) {
        retryWhenActiveRef.current = true;
        hls?.destroy();
        hls = null;
        hlsRef.current = null;
        return;
      }
      if (usingFallback) {
        setLoading(false);
        setFailed(true);
        if (activeRef.current) onReadyRef.current?.();
        return;
      }
      usingFallback = true;
      hls?.destroy();
      hls = null;
      hlsRef.current = null;
      video.src = fallbackUrl;
      video.load();
      video.addEventListener('loadedmetadata', playIfActive, { once: true });
    };

    // 디코드 오류: 재생기를 한 번 다시 붙여 보고, 또 나면 원본으로
    const recoverMedia = () => {
      if (cancelled || !hls) return;
      if (mediaRecovered) {
        useFallback();
        return;
      }
      mediaRecovered = true;
      const at = video.currentTime;
      video.addEventListener('loadedmetadata', playIfActive, { once: true });
      hls.recoverMediaError();
      // 치명 오류 때 hls.js가 받기를 멈춰 두므로 직접 다시 시작한다
      hls.startLoad(at > 0 ? at : -1);
    };

    const onVideoError = () => {
      if (!hls) useFallback();
      else if (video.error) recoverMedia();
    };

    video.muted = mutedRef.current;
    video.playsInline = true;
    video.addEventListener('error', onVideoError);

    const setupNativeOrFallback = () => {
      if (cancelled) return;
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = hlsUrl;
        video.addEventListener('loadedmetadata', playIfActive, { once: true });
      } else {
        useFallback();
      }
    };

    const hasMse = typeof MediaSource !== 'undefined' || typeof (window as unknown as { ManagedMediaSource?: unknown }).ManagedMediaSource !== 'undefined';
    if (hasMse) {
      void loadHls().then(Hls => {
        if (cancelled) return;
        if (Hls.isSupported()) {
          hls = new Hls({
            enableWorker: true,
            lowLatencyMode: false,
            maxBufferLength: activeRef.current ? 20 : 4,
            startFragPrefetch: true,
          });
          hlsRef.current = hls;
          hls.loadSource(hlsUrl);
          hls.attachMedia(video);
          hls.on(Hls.Events.MANIFEST_PARSED, playIfActive);
          stopSeekGuard = guardFastSeek(Hls, hls, video);
          hls.on(Hls.Events.FRAG_BUFFERED, () => { networkTries = 0; });
          hls.on(Hls.Events.ERROR, (_ev, data) => {
            const code = data.response?.code ?? 0;
            // 조각 401은 hls.js가 치명으로 올리지 않고 30초 넘게 같은 토큰으로 되풀이한다 → 바로 갱신한다
            if (cancelled || !hls || (!data.fatal && code !== 401)) return;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              // 404 등은 다시 받아도 같다(HLS가 없는 영상) → 기다리지 않고 바로 원본으로
              const permanent = code >= 400 && code < 500 && code !== 401 && code !== 408 && code !== 429;
              if (!permanent && networkTries < HLS_RETRY_MS.length) {
                const wait = HLS_RETRY_MS[networkTries++];
                const playlistStage = !data.frag;
                const again = () => {
                  if (cancelled || !hls) return;
                  if (playlistStage) hls.loadSource(hlsUrl);
                  else hls.startLoad();
                };
                clearTimeout(retryTimer);
                if (code === 401) {
                  hls.stopLoad();
                  void api.refreshMediaSession().then(again);
                } else {
                  retryTimer = setTimeout(again, wait);
                }
                return;
              }
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !/codec/i.test(data.details)) {
              recoverMedia();
              return;
            }
            useFallback();
          });
        } else {
          setupNativeOrFallback();
        }
      }).catch(() => {
        setupNativeOrFallback();
      });
    } else {
      setupNativeOrFallback();
    }

    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      stopSeekGuard?.();
      video.removeEventListener('error', onVideoError);
      hls?.destroy();
      hlsRef.current = null;
      video.removeAttribute('src');
      video.load();
    };
  }, [item.id, item.filename, retryCount, shouldLoad]);

  useEffect(() => {
    if (active && retryWhenActiveRef.current) setRetryCount(c => c + 1);
  }, [active]);

  useEffect(() => {
    const video = videoRef.current;
    if (video) video.muted = muted;
  }, [muted]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || failed) return;
    if (active && !paused) {
      video.muted = mutedRef.current;
      const p = video.play();
      if (p && typeof p.catch === 'function') {
        p.catch((err: unknown) => {
          // 영상을 붙이는 중 취소된 재생(AbortError)은 소리가 막힌 게 아니다 — 음소거로 바꾸지 않는다
          if ((err as Error)?.name !== 'NotAllowedError') return;
          if (!activeRef.current || pausedRef.current) return;
          if (!video.muted) {
            video.muted = true;
            onAutoplayMutedRef.current();
            video.play().catch(() => {});
          }
        });
      }
    } else {
      video.pause();
      if (!active) video.currentTime = 0;
    }
  }, [active, paused, failed]);

  const handleStageClick = (e: React.MouseEvent) => {
    const now = Date.now();
    const prev = lastTapRef.current;
    if (prev && now - prev.time < 260 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 48) {
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current);
        singleTapTimerRef.current = null;
      }
      lastTapRef.current = null;
      onDoubleTap(e.clientX, e.clientY);
      return;
    }
    lastTapRef.current = { time: now, x: e.clientX, y: e.clientY };
    if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
    singleTapTimerRef.current = setTimeout(() => {
      singleTapTimerRef.current = null;
      onSingleTap();
    }, 230);
  };

  return (
    <div className={styles.videoStage} onClick={handleStageClick}>
      {loading && !failed && (
        <div className={styles.videoSpinnerWrap}>
          <div className={styles.videoSpinner} />
        </div>
      )}
      {!failed && (
        <video
          ref={videoRef}
          className={styles.video}
          controls={false}
          loop={loop}
          playsInline
          muted={muted}
          preload="auto"
          poster={posterUrl}
          onCanPlay={() => { setLoading(false); if (activeRef.current) onReadyRef.current?.(); }}
          onPlaying={() => { setLoading(false); if (activeRef.current) onReadyRef.current?.(); }}
          onEnded={active ? () => {
            prevTimeRef.current = 0;
            onCycleEndRef.current?.();
            onEnded?.();
          } : undefined}
          onSeeked={active ? e => {
            const v = e.currentTarget;
            const cur = v.currentTime;
            const dur = v.duration;
            if (!pausedRef.current && Number.isFinite(dur) && dur > 0.2) {
              const nearEnd = Math.max(dur - 1.2, dur * 0.65);
              if (prevTimeRef.current >= nearEnd && cur < prevTimeRef.current - 0.15 && cur <= Math.min(1.2, dur * 0.45)) {
                prevTimeRef.current = cur;
                onCycleEndRef.current?.();
                return;
              }
            }
            prevTimeRef.current = cur;
          } : undefined}
          onTimeUpdate={active ? e => {
            const v = e.currentTarget;
            const cur = v.currentTime;
            const dur = v.duration;
            if (!pausedRef.current && Number.isFinite(dur) && dur > 0.2) {
              const nearEnd = Math.max(dur - 1.2, dur * 0.65);
              if (prevTimeRef.current >= nearEnd && cur < prevTimeRef.current - 0.15 && cur <= Math.min(1.2, dur * 0.45)) {
                onCycleEndRef.current?.();
              }
              prevTimeRef.current = cur;
            }
            onTime?.(cur, dur);
          } : undefined}
          onLoadedMetadata={onTime ? e => onTime(e.currentTarget.currentTime, e.currentTarget.duration) : undefined}
        />
      )}
      {failed && (
        <div className={styles.mediaError} onClick={e => e.stopPropagation()}>
          <span>불러오지 못했어요</span>
          <button type="button" className={styles.retryBtn} onClick={() => { setFailed(false); setRetryCount(c => c + 1); }}>
            다시 시도
          </button>
        </div>
      )}
    </div>
  );
}

function LikeFaceCircle({
  loaded,
  className,
  onError,
}: {
  loaded: LoadedLikeFace;
  className?: string;
  onError?: () => void;
}) {
  const [dims, setDims] = useState<{ w: number; h: number }>({
    w: loaded.natW,
    h: loaded.natH,
  });

  useEffect(() => {
    setDims({ w: loaded.natW, h: loaded.natH });
  }, [loaded.url, loaded.natW, loaded.natH]);

  const imgStyle = dims.w > 0 && dims.h > 0
    ? calcLikeFaceImgStyle(loaded.face, dims.w, dims.h)
    : undefined;

  return (
    <span className={`${styles.likeFaceFrame} ${className ?? ''}`} aria-hidden="true">
      <span className={styles.likeFaceClip}>
        <img
          src={loaded.url}
          alt=""
          draggable={false}
          className={styles.likeFaceImg}
          style={imgStyle ? { ...imgStyle, opacity: 1 } : { opacity: 0 }}
          onLoad={e => {
            const img = e.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              setDims(prev =>
                prev.w === img.naturalWidth && prev.h === img.naturalHeight
                  ? prev
                  : { w: img.naturalWidth, h: img.naturalHeight },
              );
            }
          }}
          onError={() => {
            markLikeFaceFailed(loaded.face.mediaId);
            onError?.();
          }}
        />
      </span>
    </span>
  );
}

export default function MediaViewer({
  items,
  index,
  user,
  onClose,
  onNavigate,
  onDelete,
  onGone,
  onLikeToggle,
  onFavoriteToggle,
  onDateChange,
  onCommentCountChange,
  onNoteChange,
  initialSlideshow,
  hasMore,
  onLoadMore,
  events: externalEvents,
}: Props) {
  const isMaster = user.role === 'master';
  const canNote = !!user.notesEnabled;
  const safeInitial = Math.max(0, Math.min(index, Math.max(0, items.length - 1)));

  const [activeIndex, setActiveIndex] = useState(safeInitial);
  const [windowStart, setWindowStart] = useState(() => calcWindowStart(safeInitial, items.length));
  const [chromeHidden, setChromeHidden] = useState(false);
  const [activeSheet, setActiveSheet] = useState<SheetKind>(null);
  const [slideshow, setSlideshow] = useState(!!initialSlideshow);
  const [muted, setMuted] = useState(false);
  const [autoplayMutedHint, setAutoplayMutedHint] = useState(false);
  const [paused, setPaused] = useState(false);
  const [progress, setProgress] = useState({ current: 0, duration: 0 });
  const [isZoomed, setIsZoomed] = useState(false);
  const [heartBursts, setHeartBursts] = useState<HeartBurst[]>([]);
  const [likePopId, setLikePopId] = useState<number | null>(null);
  const [likeFace, setLikeFace] = useState<LikeFaceOverlay | null>(null);
  const [likeFaceBurst, setLikeFaceBurst] = useState<LikeFaceBurst | null>(null);
  const [likeHint, setLikeHint] = useState<LikeHintState | null>(null);
  const [commentHint, setCommentHint] = useState<CommentHintState | null>(null);
  const [avatarErr, setAvatarErr] = useState(false);
  const [localEvents, setLocalEvents] = useState<GalleryEvent[]>([]);
  const events = externalEvents ?? localEvents;
  const [readySlideId, setReadySlideId] = useState<number | null>(null);
  const [detailMap, setDetailMap] = useState<Record<number, MediaItem>>({});
  const [noteMap, setNoteMap] = useState<Record<number, NoteInfo>>({});
  const [captionExpanded, setCaptionExpanded] = useState(false);
  const [editingDate, setEditingDate] = useState(false);
  const [savingDate, setSavingDate] = useState(false);
  const [dateValue, setDateValue] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [swipeHintMode, setSwipeHintMode] = useState<SwipeHintMode>(null);
  const swipeHintVisible = swipeHintMode !== null;
  const isIntroSwipeHint = swipeHintMode === 'intro';
  const [commentSparkleItemId, setCommentSparkleItemId] = useState<number | null>(null);
  const [desktopInput, setDesktopInput] = useState(() => isDesktopInput());

  // 관리자 전용 공유 범위 (family-scope)
  const [scope, setScope] = useState<{ linked: boolean; shared: boolean; externalShared: boolean } | null>(null);
  const [scopeLoading, setScopeLoading] = useState(false);
  const [scopeBusy, setScopeBusy] = useState<null | 'shared' | 'externalShared'>(null);
  const [scopeErr, setScopeErr] = useState<string | null>(null);

  const maxIndex = Math.max(0, items.length - 1);
  const effectiveIndex = items.length > 0 ? Math.min(activeIndex, maxIndex) : 0;
  let effectiveWindowStart = items.length <= WINDOW_SPAN + 1
    ? 0
    : Math.max(0, Math.min(windowStart, Math.max(0, maxIndex - WINDOW_SPAN)));
  if (
    items.length > WINDOW_SPAN + 1 &&
    (effectiveIndex < effectiveWindowStart || effectiveIndex > effectiveWindowStart + WINDOW_SPAN)
  ) {
    effectiveWindowStart = calcWindowStart(effectiveIndex, items.length);
  }
  const effectiveWindowEnd = items.length === 0
    ? -1
    : Math.min(maxIndex, effectiveWindowStart + WINDOW_SPAN);
  const renderStart = items.length === 0
    ? 0
    : Math.max(effectiveWindowStart, effectiveIndex - RENDER_RADIUS);
  const renderEnd = items.length === 0
    ? -1
    : Math.min(effectiveWindowEnd, effectiveIndex + RENDER_RADIUS);
  const topSlots = Math.max(0, renderStart - effectiveWindowStart);
  const bottomSlots = Math.max(0, effectiveWindowEnd - renderEnd);

  const rootRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const activeSlideRef = useRef<HTMLElement | null>(null);
  const activeVideoRef = useRef<HTMLVideoElement | null>(null);
  const viewedRef = useRef<Set<number>>(new Set());
  const detailFetchingRef = useRef<Set<number>>(new Set());
  const noteFetchingRef = useRef<Set<number>>(new Set());
  const noteMapRef = useRef<Record<number, NoteInfo>>({});
  noteMapRef.current = noteMap;
  const likePendingRef = useRef<Set<number>>(new Set());
  const favPendingRef = useRef<Set<number>>(new Set());
  const burstSeqRef = useRef(0);
  const likeFaceSeqRef = useRef(0);
  const likeFaceTokenRef = useRef(0);
  const likeFaceHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const likeFaceEndTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const likePopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const likeHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commentHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commentRailItemRef = useRef<HTMLDivElement>(null);
  const chromeHiddenRef = useRef(chromeHidden);
  chromeHiddenRef.current = chromeHidden;
  const likeHintVisibleRef = useRef(false);
  likeHintVisibleRef.current = likeHint !== null;
  const commentHintVisibleRef = useRef(false);
  commentHintVisibleRef.current = commentHint !== null;
  const activeIndexRef = useRef(safeInitial);
  activeIndexRef.current = effectiveIndex;
  const windowStartRef = useRef(effectiveWindowStart);
  windowStartRef.current = effectiveWindowStart;
  const prevWindowStartRef = useRef(effectiveWindowStart);
  const itemsLenRef = useRef(items.length);
  itemsLenRef.current = items.length;
  const prevPropIndexRef = useRef(index);
  const pendingScrollIndexRef = useRef<number | null>(safeInitial);
  const touchingRef = useRef(false);
  const targetIndexRef = useRef(safeInitial);
  const lastReportedIndexRef = useRef(safeInitial);
  const wheelLockUntilRef = useRef(0);
  const scrollRafRef = useRef<number | null>(null);
  const autoScrollTargetRef = useRef<{ target: number; until: number } | null>(null);
  const ignoreScrollUntilRef = useRef(0);
  const lastManualBackSeekRef = useRef(0);
  const onNavigateRef = useRef(onNavigate);
  onNavigateRef.current = onNavigate;

  const rawItem = items[effectiveIndex];
  const activeItem: MediaItem | undefined = useMemo(() => {
    if (!rawItem) return undefined;
    const fetched = detailMap[rawItem.id];
    if (!fetched) return rawItem;
    return {
      ...fetched,
      ...rawItem,
      uploaderName: rawItem.uploaderName ?? fetched.uploaderName,
      uploaderImage: rawItem.uploaderImage !== undefined ? rawItem.uploaderImage : fetched.uploaderImage,
      uploaderId: rawItem.uploaderId ?? fetched.uploaderId,
      originalName: rawItem.originalName ?? fetched.originalName,
      likeCount: rawItem.likeCount ?? fetched.likeCount,
      commentCount: rawItem.commentCount ?? fetched.commentCount,
      liked: rawItem.liked ?? fetched.liked,
      favorited: rawItem.favorited ?? fetched.favorited,
      viewers: rawItem.viewers ?? fetched.viewers,
      downloaders: rawItem.downloaders ?? fetched.downloaders,
      shareCount: rawItem.shareCount ?? fetched.shareCount,
      duration: rawItem.duration !== undefined ? rawItem.duration : fetched.duration,
      width: rawItem.width !== undefined ? rawItem.width : fetched.width,
      height: rawItem.height !== undefined ? rawItem.height : fetched.height,
      hasNote: rawItem.hasNote !== undefined ? rawItem.hasNote : fetched.hasNote,
    };
  }, [rawItem, detailMap]);

  const closeSheet = useCallback(() => {
    setActiveSheet(null);
    setEditingDate(false);
    setConfirmDelete(false);
  }, []);
  useBackClose(activeSheet !== null, closeSheet, 'viewer-sheet');

  useEffect(() => {
    if (externalEvents !== undefined) return;
    api.getGalleryEvents().then(setLocalEvents).catch(() => {});
  }, [externalEvents]);

  const activeReady = activeItem !== undefined && readySlideId === activeItem.id;
  const markActiveReady = useCallback(() => {
    if (activeItemIdRef.current !== undefined) {
      setReadySlideId(activeItemIdRef.current);
    }
  }, []);
  useEffect(() => {
    const id = activeItem?.id;
    if (id === undefined) return;
    if (readySlideId === id) return;
    const timer = window.setTimeout(() => {
      setReadySlideId(cur => (cur === id ? cur : id));
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [activeItem?.id, readySlideId]);

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, []);

  useEffect(() => {
    const onFs = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const syncTrackScrollTo = useCallback((targetIndex: number, origin: number): boolean => {
    const track = trackRef.current;
    if (!track) return false;
    const h = getTrackHeight(track);
    if (h <= 0) return false;
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
    const activeSlide = activeSlideRef.current;
    const top = activeSlide && Number(activeSlide.dataset.slideIndex) === targetIndex
      ? activeSlide.offsetTop
      : (targetIndex - origin) * h;
    ignoreScrollUntilRef.current = Date.now() + 150;
    const prevBehavior = track.style.scrollBehavior;
    track.style.scrollBehavior = 'auto';
    track.scrollTop = top;
    track.style.scrollBehavior = prevBehavior;
    return true;
  }, []);

  useLayoutEffect(() => {
    const propChanged = index !== prevPropIndexRef.current;
    prevPropIndexRef.current = index;
    if (items.length === 0) return;
    const maxIdx = items.length - 1;

    if (propChanged) {
      if (index === lastReportedIndexRef.current && index === activeIndexRef.current && activeIndex <= maxIdx) {
        return;
      }
      const clamped = Math.max(0, Math.min(index, maxIdx));
      lastReportedIndexRef.current = clamped;
      activeIndexRef.current = clamped;
      targetIndexRef.current = clamped;
      pendingScrollIndexRef.current = clamped;
      setActiveIndex(clamped);
      const nextOrigin =
        clamped < windowStartRef.current || clamped > windowStartRef.current + WINDOW_SPAN
          ? calcWindowStart(clamped, items.length)
          : windowStartRef.current;
      if (nextOrigin !== windowStartRef.current) {
        setWindowStart(nextOrigin);
      }
      return;
    }

    if (activeIndex > maxIdx) {
      lastReportedIndexRef.current = maxIdx;
      activeIndexRef.current = maxIdx;
      targetIndexRef.current = maxIdx;
      pendingScrollIndexRef.current = maxIdx;
      setActiveIndex(maxIdx);
      onNavigateRef.current(maxIdx);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, items.length]);

  useLayoutEffect(() => {
    if (items.length === 0) return;

    if (items.length > WINDOW_SPAN + 1) {
      const urgentStart = effectiveWindowStart > 0 && effectiveIndex - effectiveWindowStart <= WINDOW_IMMEDIATE_MARGIN;
      const urgentEnd = effectiveWindowEnd < maxIndex && effectiveWindowEnd - effectiveIndex <= WINDOW_IMMEDIATE_MARGIN;
      if (urgentStart || urgentEnd) {
        const nextStart = calcWindowStart(effectiveIndex, items.length);
        if (nextStart !== effectiveWindowStart) {
          pendingScrollIndexRef.current = effectiveIndex;
          setWindowStart(nextStart);
          return;
        }
      }
    }

    if (windowStart !== effectiveWindowStart) {
      setWindowStart(effectiveWindowStart);
    }

    const windowShifted = prevWindowStartRef.current !== effectiveWindowStart;
    if (pendingScrollIndexRef.current === effectiveIndex || windowShifted) {
      if (syncTrackScrollTo(effectiveIndex, effectiveWindowStart)) {
        if (pendingScrollIndexRef.current === effectiveIndex) {
          pendingScrollIndexRef.current = null;
        }
        prevWindowStartRef.current = effectiveWindowStart;
      }
    }
  }, [effectiveIndex, effectiveWindowStart, effectiveWindowEnd, maxIndex, items.length, windowStart, syncTrackScrollTo]);

  useEffect(() => {
    if (items.length <= WINDOW_SPAN + 1) return;
    const nearStart = effectiveWindowStart > 0 && effectiveIndex - effectiveWindowStart < WINDOW_REBASE_MARGIN;
    const nearEnd = effectiveWindowEnd < maxIndex && effectiveWindowEnd - effectiveIndex < WINDOW_REBASE_MARGIN;
    if (!nearStart && !nearEnd) return;
    const timer = setTimeout(() => {
      if (touchingRef.current) return;
      const nextStart = calcWindowStart(activeIndexRef.current, itemsLenRef.current);
      if (nextStart !== windowStartRef.current) {
        pendingScrollIndexRef.current = activeIndexRef.current;
        setWindowStart(nextStart);
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [effectiveIndex, effectiveWindowStart, effectiveWindowEnd, maxIndex, items.length]);

  const hasActiveItem = !!activeItem;
  useEffect(() => {
    const onResize = () => {
      setDesktopInput(isDesktopInput());
      syncTrackScrollTo(activeIndexRef.current, windowStartRef.current);
    };
    window.addEventListener('resize', onResize);

    const track = trackRef.current;
    let ro: ResizeObserver | null = null;
    if (track && typeof ResizeObserver !== 'undefined') {
      let prevH = getTrackHeight(track);
      ro = new ResizeObserver(() => {
        const nextH = getTrackHeight(track);
        if (nextH <= 0) return;
        const hasPending = pendingScrollIndexRef.current !== null;
        if (!hasPending && Math.abs(nextH - prevH) < 0.5) return;
        prevH = nextH;
        const target = pendingScrollIndexRef.current ?? activeIndexRef.current;
        if (syncTrackScrollTo(target, windowStartRef.current) && pendingScrollIndexRef.current === target) {
          pendingScrollIndexRef.current = null;
          prevWindowStartRef.current = windowStartRef.current;
        }
      });
      ro.observe(track);
    }

    return () => {
      window.removeEventListener('resize', onResize);
      ro?.disconnect();
    };
  }, [hasActiveItem, syncTrackScrollTo]);

  useEffect(() => {
    if (!rawItem || rawItem.uploaderName !== undefined) return;
    if (detailMap[rawItem.id] || detailFetchingRef.current.has(rawItem.id)) return;
    detailFetchingRef.current.add(rawItem.id);
    api.getMediaDetail(rawItem.id)
      .then(detail => setDetailMap(prev => ({ ...prev, [detail.id]: detail })))
      .catch(() => {})
      .finally(() => { detailFetchingRef.current.delete(rawItem.id); });
  }, [rawItem, detailMap]);

  // 현재 사진 및 앞뒤 1장의 한 줄 기록 미리 불러오기
  // 관리자(canNote): 기존 /api/notes/media/:id, 비관리자: 읽기 전용 /api/media/:id/caption
  useEffect(() => {
    if (items.length === 0) return;
    const indices = activeReady ? [effectiveIndex, effectiveIndex + 1, effectiveIndex - 1] : [effectiveIndex];
    for (const idx of indices) {
      if (idx < 0 || idx >= items.length) continue;
      const targetId = items[idx]?.id;
      if (!targetId) continue;
      if (noteMapRef.current[targetId] !== undefined || noteFetchingRef.current.has(targetId)) continue;
      noteFetchingRef.current.add(targetId);
      const req = canNote
        ? api.getMediaNote(targetId)
        : api.getMediaCaption(targetId).then((res): NoteInfo => ({ text: res.text }));
      req
        .then(info => {
          setNoteMap(prev => ({ ...prev, [targetId]: info }));
        })
        .catch(() => {})
        .finally(() => {
          noteFetchingRef.current.delete(targetId);
        });
    }
  }, [canNote, items, effectiveIndex, activeReady]);

  useEffect(() => {
    if (hasMore && onLoadMore && items.length > 0 && effectiveIndex >= items.length - 3) {
      onLoadMore();
    }
  }, [effectiveIndex, items.length, hasMore, onLoadMore]);

  useEffect(() => {
    setAvatarErr(false);
    setPaused(false);
    setProgress({ current: 0, duration: 0 });
    setEditingDate(false);
    setConfirmDelete(false);
    setIsZoomed(false);
    setCaptionExpanded(false);
    setSwipeHintMode(null);
    setScope(null);
    setScopeErr(null);
    if (activeItem?.id !== undefined && sessionLastHintItemId !== null && sessionLastHintItemId !== activeItem.id) {
      sessionLastHintItemId = null;
    }
  }, [activeItem?.id]);

  // 넘김 안내 조건용 최신 상태 참조
  const hasNext = effectiveIndex < items.length - 1;
  const nextItem = hasNext ? items[effectiveIndex + 1] : undefined;
  const initialItemIdRef = useRef<number | undefined>(items[safeInitial]?.id);
  const openedWithSlideshowRef = useRef(!!initialSlideshow);
  const introHintPendingRef = useRef(false);
  const activeItemIdRef = useRef<number | undefined>(activeItem?.id);
  activeItemIdRef.current = activeItem?.id;
  const activeLikedRef = useRef<boolean>(!!activeItem?.liked);
  activeLikedRef.current = !!activeItem?.liked;
  const slideshowRef = useRef(slideshow);
  slideshowRef.current = slideshow;
  const activeSheetRef = useRef(activeSheet);
  activeSheetRef.current = activeSheet;
  const isZoomedRef = useRef(isZoomed);
  isZoomedRef.current = isZoomed;
  const hasNextRef = useRef(hasNext);
  hasNextRef.current = hasNext;
  const swipeHintVisibleRef = useRef(swipeHintVisible);
  swipeHintVisibleRef.current = swipeHintVisible;

  const markManualNavigated = useCallback(() => {
    sessionNavigated = true;
    sessionIntroHintDone = true;
    introHintPendingRef.current = false;
    setSwipeHintMode(null);
  }, []);

  const triggerIntroSwipeHint = useCallback(() => {
    introHintPendingRef.current = false;
    const id = activeItemIdRef.current;
    if (
      id === undefined ||
      id !== initialItemIdRef.current ||
      sessionIntroHintDone ||
      sessionNavigated ||
      swipeHintVisibleRef.current ||
      openedWithSlideshowRef.current ||
      slideshowRef.current ||
      activeSheetRef.current !== null ||
      isZoomedRef.current ||
      !hasNextRef.current
    ) {
      return;
    }
    sessionIntroHintDone = true;
    setSwipeHintMode('intro');
  }, []);

  const triggerSwipeHint = useCallback(() => {
    const id = activeItemIdRef.current;
    if (
      id === undefined ||
      sessionNavigated ||
      sessionLastHintItemId === id ||
      swipeHintVisibleRef.current ||
      slideshowRef.current ||
      activeSheetRef.current !== null ||
      isZoomedRef.current ||
      !hasNextRef.current
    ) {
      return;
    }
    sessionLastHintItemId = id;
    sessionIntroHintDone = true;
    introHintPendingRef.current = false;
    setSwipeHintMode('full');
  }, []);

  const handleVideoCycleEnd = useCallback(() => {
    if (Date.now() - lastManualBackSeekRef.current < 500) return;
    triggerSwipeHint();
  }, [triggerSwipeHint]);

  // 앱 시작 후 뷰어 첫 열기 시 첫 장에서 짧은 넘김 안내 1회 표시 (0.8초 뒤 시작, 1회 빼꼼 후 2.5초 뒤 사라짐)
  useEffect(() => {
    if (
      sessionIntroHintDone ||
      sessionNavigated ||
      openedWithSlideshowRef.current ||
      !activeItem ||
      activeItem.id !== initialItemIdRef.current ||
      slideshow ||
      activeSheet !== null ||
      isZoomed ||
      !hasNext
    ) {
      introHintPendingRef.current = false;
      return;
    }
    introHintPendingRef.current = true;
    let cancelled = false;
    const el = rootRef.current;
    const detach = () => {
      el?.removeEventListener('touchstart', cancelBeforeShow, { capture: true });
      el?.removeEventListener('pointerdown', cancelBeforeShow, { capture: true });
      el?.removeEventListener('wheel', cancelBeforeShow, { capture: true });
      window.removeEventListener('keydown', cancelBeforeShow, { capture: true });
    };
    const cancelBeforeShow = () => {
      if (cancelled) return;
      cancelled = true;
      clearTimeout(timer);
      detach();
      introHintPendingRef.current = false;
      sessionIntroHintDone = true;
    };
    const timer = setTimeout(() => {
      if (cancelled) return;
      cancelled = true;
      detach();
      triggerIntroSwipeHint();
    }, SWIPE_HINT_INTRO_DELAY_MS);
    el?.addEventListener('touchstart', cancelBeforeShow, { passive: true, capture: true });
    el?.addEventListener('pointerdown', cancelBeforeShow, { passive: true, capture: true });
    el?.addEventListener('wheel', cancelBeforeShow, { passive: true, capture: true });
    window.addEventListener('keydown', cancelBeforeShow, { capture: true });
    return () => {
      cancelled = true;
      introHintPendingRef.current = false;
      clearTimeout(timer);
      detach();
    };
  }, [activeItem?.id, slideshow, activeSheet, isZoomed, hasNext, triggerIntroSwipeHint]);

  // 사진에서 20초 이상 머무르면 넘김 안내 1회 표시
  useEffect(() => {
    if (
      sessionNavigated ||
      !activeItem ||
      activeItem.type === 'video' ||
      slideshow ||
      activeSheet !== null ||
      isZoomed ||
      !hasNext ||
      sessionLastHintItemId === activeItem.id
    ) {
      return;
    }
    const timer = setTimeout(() => {
      triggerSwipeHint();
    }, SWIPE_HINT_PHOTO_DELAY_MS);
    return () => clearTimeout(timer);
  }, [activeItem?.id, activeItem?.type, slideshow, activeSheet, isZoomed, hasNext, triggerSwipeHint]);

  // 안내 표시 중 조건이 깨지거나 시간이 끝나면 종료, 사용자가 화면을 건드리면 즉시 사라짐
  useEffect(() => {
    if (swipeHintMode && (slideshow || activeSheet !== null || isZoomed || !hasNext)) {
      setSwipeHintMode(null);
    }
  }, [swipeHintMode, slideshow, activeSheet, isZoomed, hasNext]);

  useEffect(() => {
    if (!swipeHintMode) return;
    const duration = swipeHintMode === 'intro' ? SWIPE_HINT_INTRO_DURATION_MS : SWIPE_HINT_DURATION_MS;
    const timer = setTimeout(() => setSwipeHintMode(null), duration);
    const dismiss = () => setSwipeHintMode(null);
    const el = rootRef.current;
    el?.addEventListener('touchstart', dismiss, { passive: true, capture: true });
    el?.addEventListener('pointerdown', dismiss, { passive: true, capture: true });
    el?.addEventListener('wheel', dismiss, { passive: true, capture: true });
    window.addEventListener('keydown', dismiss, { capture: true });
    return () => {
      clearTimeout(timer);
      el?.removeEventListener('touchstart', dismiss, { capture: true });
      el?.removeEventListener('pointerdown', dismiss, { capture: true });
      el?.removeEventListener('wheel', dismiss, { capture: true });
      window.removeEventListener('keydown', dismiss, { capture: true });
    };
  }, [swipeHintMode]);

  // 공유설정 시트 열릴 때 family-scope 조회 (관리자 전용)
  useEffect(() => {
    if (!isMaster || activeSheet !== 'share' || !activeItem) return;
    let alive = true;
    setScopeLoading(true);
    setScopeErr(null);
    api.getFamilyScope(activeItem.id)
      .then(d => { if (alive) setScope(d); })
      .catch(e => { if (alive) setScopeErr(e instanceof Error ? e.message : '불러오지 못했어요'); })
      .finally(() => { if (alive) setScopeLoading(false); });
    return () => { alive = false; };
  }, [isMaster, activeSheet, activeItem?.id]);

  const onGoneRef = useRef(onGone);
  onGoneRef.current = onGone;
  useEffect(() => {
    const id = activeItem?.id;
    if (!id || viewedRef.current.has(id)) return;
    const timer = setTimeout(() => {
      if (viewedRef.current.has(id)) return;
      viewedRef.current.add(id);
      api.recordView(id).catch(e => { if (e?.status === 404) onGoneRef.current?.(id); });
    }, 300);
    return () => clearTimeout(timer);
  }, [activeItem?.id]);

  const clearLikeFaceTimers = useCallback(() => {
    if (likeFaceHoldTimerRef.current) {
      clearTimeout(likeFaceHoldTimerRef.current);
      likeFaceHoldTimerRef.current = null;
    }
    if (likeFaceEndTimerRef.current) {
      clearTimeout(likeFaceEndTimerRef.current);
      likeFaceEndTimerRef.current = null;
    }
  }, []);

  const cancelLikeFace = useCallback(() => {
    likeFaceTokenRef.current += 1;
    clearLikeFaceTimers();
    setLikeFace(null);
    setLikeFaceBurst(null);
  }, [clearLikeFaceTimers]);

  const dismissLikeHint = useCallback(() => {
    if (!likeHintVisibleRef.current && sessionLikeHintPending === null && !likeHintTimerRef.current) return;
    sessionLikeHintPending = null;
    if (likeHintTimerRef.current) {
      clearTimeout(likeHintTimerRef.current);
      likeHintTimerRef.current = null;
    }
    likeHintVisibleRef.current = false;
    setLikeHint(null);
  }, []);

  const dismissCommentHint = useCallback(() => {
    if (!commentHintVisibleRef.current && sessionCommentHintPending === null && !commentHintTimerRef.current) return;
    sessionCommentHintPending = null;
    if (commentHintTimerRef.current) {
      clearTimeout(commentHintTimerRef.current);
      commentHintTimerRef.current = null;
    }
    commentHintVisibleRef.current = false;
    setCommentHint(null);
  }, []);

  const clearCommentHintFace = useCallback(() => {
    if (sessionCommentHintPending) {
      sessionCommentHintPending = { ...sessionCommentHintPending, loaded: null };
    }
    setCommentHint(cur => (cur && cur.loaded ? { ...cur, loaded: null } : cur));
  }, []);

  const openComments = useCallback(() => {
    sessionSparklePendingId = null;
    setCommentSparkleItemId(null);
    dismissCommentHint();
    setActiveSheet('comments');
  }, [dismissCommentHint]);

  const clampBurstPoint = useCallback((x: number, y: number) => {
    if (typeof window === 'undefined') return { x, y };
    const pad = window.innerWidth <= 320 ? 48 : 60;
    return {
      x: Math.max(pad, Math.min(window.innerWidth - pad, x)),
      y: Math.max(pad, Math.min(window.innerHeight - pad, y)),
    };
  }, []);

  const spawnHeartBurst = useCallback((x: number, y: number) => {
    const id = ++burstSeqRef.current;
    setHeartBursts(prev => [...prev, { id, x, y }]);
    setTimeout(() => {
      setHeartBursts(prev => prev.filter(b => b.id !== id));
    }, 750);
  }, []);

  const triggerLikePop = useCallback((itemId: number) => {
    if (likePopTimerRef.current) clearTimeout(likePopTimerRef.current);
    setLikePopId(itemId);
    likePopTimerRef.current = setTimeout(() => {
      likePopTimerRef.current = null;
      setLikePopId(cur => (cur === itemId ? null : cur));
    }, 380);
  }, []);

  const playLikeFace = useCallback((
    itemId: number,
    loaded: LoadedLikeFace,
    burstCoords?: { x: number; y: number },
  ) => {
    clearLikeFaceTimers();
    if (likePopTimerRef.current) {
      clearTimeout(likePopTimerRef.current);
      likePopTimerRef.current = null;
    }
    setLikePopId(null);
    const seq = ++likeFaceSeqRef.current;
    setLikeFace({ itemId, seq, loaded, phase: 'in' });
    if (burstCoords) {
      const pos = clampBurstPoint(burstCoords.x, burstCoords.y);
      setLikeFaceBurst({ id: seq, x: pos.x, y: pos.y, loaded, phase: 'in' });
    } else {
      setLikeFaceBurst(null);
    }
    likeFaceHoldTimerRef.current = setTimeout(() => {
      likeFaceHoldTimerRef.current = null;
      setLikeFace(cur => (cur && cur.seq === seq ? { ...cur, phase: 'out' } : cur));
      setLikeFaceBurst(cur => (cur && cur.id === seq ? { ...cur, phase: 'out' } : cur));
      likeFaceEndTimerRef.current = setTimeout(() => {
        likeFaceEndTimerRef.current = null;
        setLikeFace(cur => (cur && cur.seq === seq ? null : cur));
        setLikeFaceBurst(cur => (cur && cur.id === seq ? null : cur));
      }, LIKE_FACE_EXIT_MS);
    }, LIKE_FACE_HOLD_MS);
  }, [clearLikeFaceTimers, clampBurstPoint]);

  const triggerLikeFaceOrFallback = useCallback((
    itemId: number,
    burstCoords?: { x: number; y: number },
  ) => {
    const token = ++likeFaceTokenRef.current;
    const ready = takeReadyLikeFace(false);
    if (ready) {
      playLikeFace(itemId, ready, burstCoords);
      return;
    }
    if (isLikeFaceDisabled()) {
      triggerLikePop(itemId);
      if (burstCoords) spawnHeartBurst(burstCoords.x, burstCoords.y);
      return;
    }
    triggerLikePop(itemId);
    void waitLikeFace(450).then(loaded => {
      if (likeFaceTokenRef.current !== token) return;
      if (activeItemIdRef.current !== itemId || !activeLikedRef.current) return;
      if (loaded) {
        playLikeFace(itemId, loaded, burstCoords);
      } else if (burstCoords) {
        spawnHeartBurst(burstCoords.x, burstCoords.y);
      }
    });
  }, [playLikeFace, spawnHeartBurst, triggerLikePop]);

  // 현재 장이 로드된 뒤 다음에 쓸 설이 얼굴 1장을 미리 불러 둔다 (첫 장 대역폭 경합 방지)
  useEffect(() => {
    if (!activeReady) return;
    void prepareNextLikeFace();
  }, [activeReady]);

  // 다른 항목으로 넘어가면 진행 중이던 좋아요 얼굴 연출 정리
  useEffect(() => {
    cancelLikeFace();
  }, [activeItem?.id, cancelLikeFace]);

  // 언마운트 시 좋아요 얼굴/말풍선 타이머 정리
  useEffect(() => {
    return () => {
      likeFaceTokenRef.current += 1;
      if (likeFaceHoldTimerRef.current) clearTimeout(likeFaceHoldTimerRef.current);
      if (likeFaceEndTimerRef.current) clearTimeout(likeFaceEndTimerRef.current);
      if (likePopTimerRef.current) clearTimeout(likePopTimerRef.current);
      if (likeHintTimerRef.current) clearTimeout(likeHintTimerRef.current);
      if (commentHintTimerRef.current) clearTimeout(commentHintTimerRef.current);
    };
  }, []);

  // 댓글 유도(5·15·25…) + 설이 얼굴 안내(10·20·30…): 이번 페이지 로드 동안 새 미디어 본 수 공유 카운터
  useEffect(() => {
    const id = activeItem?.id;
    if (id === undefined) return;
    if (!sessionCommentSeenIds.has(id)) {
      sessionCommentSeenIds.add(id);
      const seenCount = sessionCommentSeenIds.size;
      const canShow =
        activeSheetRef.current !== 'comments' &&
        !swipeHintVisibleRef.current &&
        !introHintPendingRef.current &&
        !slideshowRef.current;
      if (seenCount % 10 === 0) {
        sessionSparklePendingId = null;
        sessionCommentHintPending = null;
        if (canShow && activeSheetRef.current === null && !chromeHiddenRef.current) {
          const face = takeReadyLikeFace(true);
          sessionLikeHintPending = face ? { itemId: id, loaded: face } : null;
        } else {
          sessionLikeHintPending = null;
        }
      } else if (seenCount % 5 === 0) {
        sessionLikeHintPending = null;
        if (canShow) {
          sessionSparklePendingId = id;
          if (activeSheetRef.current === null && !chromeHiddenRef.current) {
            const face = takeReadyLikeFace(true);
            sessionCommentHintPending = { itemId: id, loaded: face };
          } else {
            sessionCommentHintPending = null;
          }
        } else {
          sessionSparklePendingId = null;
          sessionCommentHintPending = null;
        }
      }
    }

    if (sessionLikeHintPending && sessionLikeHintPending.itemId === id) {
      sessionSparklePendingId = null;
      sessionCommentHintPending = null;
      setCommentSparkleItemId(null);
      if (commentHintTimerRef.current) {
        clearTimeout(commentHintTimerRef.current);
        commentHintTimerRef.current = null;
      }
      setCommentHint(null);
      const pending = sessionLikeHintPending;
      setLikeHint(pending);
      if (likeHintTimerRef.current) clearTimeout(likeHintTimerRef.current);
      const timer = setTimeout(() => {
        likeHintTimerRef.current = null;
        if (sessionLikeHintPending?.itemId === id) sessionLikeHintPending = null;
        setLikeHint(cur => (cur?.itemId === id ? null : cur));
      }, LIKE_HINT_MS);
      likeHintTimerRef.current = timer;
      return () => {
        clearTimeout(timer);
        if (likeHintTimerRef.current === timer) likeHintTimerRef.current = null;
      };
    }

    if (sessionSparklePendingId === id || (sessionCommentHintPending && sessionCommentHintPending.itemId === id)) {
      sessionLikeHintPending = null;
      if (likeHintTimerRef.current) {
        clearTimeout(likeHintTimerRef.current);
        likeHintTimerRef.current = null;
      }
      setLikeHint(null);

      let sparkleTimer: ReturnType<typeof setTimeout> | null = null;
      if (sessionSparklePendingId === id) {
        setCommentSparkleItemId(id);
        sparkleTimer = setTimeout(() => {
          if (sessionSparklePendingId === id) sessionSparklePendingId = null;
          setCommentSparkleItemId(cur => (cur === id ? null : cur));
        }, COMMENT_SPARKLE_MS);
      } else {
        setCommentSparkleItemId(null);
      }

      let hintTimer: ReturnType<typeof setTimeout> | null = null;
      if (sessionCommentHintPending && sessionCommentHintPending.itemId === id) {
        const pending = sessionCommentHintPending;
        setCommentHint(pending);
        if (commentHintTimerRef.current) clearTimeout(commentHintTimerRef.current);
        hintTimer = setTimeout(() => {
          commentHintTimerRef.current = null;
          if (sessionCommentHintPending?.itemId === id) sessionCommentHintPending = null;
          setCommentHint(cur => (cur?.itemId === id ? null : cur));
        }, LIKE_HINT_MS);
        commentHintTimerRef.current = hintTimer;
      } else {
        if (commentHintTimerRef.current) {
          clearTimeout(commentHintTimerRef.current);
          commentHintTimerRef.current = null;
        }
        setCommentHint(null);
      }

      return () => {
        if (sparkleTimer) clearTimeout(sparkleTimer);
        if (hintTimer) {
          clearTimeout(hintTimer);
          if (commentHintTimerRef.current === hintTimer) commentHintTimerRef.current = null;
        }
      };
    }

    sessionSparklePendingId = null;
    sessionLikeHintPending = null;
    sessionCommentHintPending = null;
    setCommentSparkleItemId(null);
    if (likeHintTimerRef.current) {
      clearTimeout(likeHintTimerRef.current);
      likeHintTimerRef.current = null;
    }
    setLikeHint(null);
    if (commentHintTimerRef.current) {
      clearTimeout(commentHintTimerRef.current);
      commentHintTimerRef.current = null;
    }
    setCommentHint(null);
  }, [activeItem?.id]);

  useEffect(() => {
    if (activeSheet === 'comments' || swipeHintVisible || slideshow) {
      sessionSparklePendingId = null;
      setCommentSparkleItemId(null);
    }
    if (activeSheet !== null || swipeHintVisible || slideshow || chromeHidden) {
      dismissLikeHint();
      dismissCommentHint();
    }
  }, [activeSheet, swipeHintVisible, slideshow, chromeHidden, dismissLikeHint, dismissCommentHint]);

  useEffect(() => {
    if (!commentHint) return;
    const el = rootRef.current;
    if (!el) return;
    const dismissIfOutside = (e: Event) => {
      const target = e.target as Node | null;
      if (target && commentRailItemRef.current?.contains(target)) return;
      dismissCommentHint();
    };
    const dismissOnWheel = () => {
      dismissCommentHint();
    };
    el.addEventListener('touchstart', dismissIfOutside, { passive: true, capture: true });
    el.addEventListener('pointerdown', dismissIfOutside, { passive: true, capture: true });
    el.addEventListener('wheel', dismissOnWheel, { passive: true, capture: true });
    return () => {
      el.removeEventListener('touchstart', dismissIfOutside, { capture: true });
      el.removeEventListener('pointerdown', dismissIfOutside, { capture: true });
      el.removeEventListener('wheel', dismissOnWheel, { capture: true });
    };
  }, [commentHint, dismissCommentHint]);

  const goTo = useCallback((target: number, source: 'manual' | 'auto' = 'auto') => {
    const track = trackRef.current;
    const total = itemsLenRef.current;
    if (!track || total === 0) return;
    const clamped = Math.max(0, Math.min(target, total - 1));
    const cur = activeIndexRef.current;
    if (source === 'manual') {
      autoScrollTargetRef.current = null;
      if (clamped !== cur) {
        markManualNavigated();
      }
    } else if (clamped !== cur) {
      autoScrollTargetRef.current = { target: clamped, until: Date.now() + 1500 };
    }
    targetIndexRef.current = clamped;
    const h = getTrackHeight(track);
    if (h <= 0) return;

    const isAdjacent = Math.abs(clamped - cur) === 1;
    const inWindow = clamped >= windowStartRef.current && clamped <= windowStartRef.current + WINDOW_SPAN;
    if (isAdjacent && inWindow) {
      const neighbor = track.querySelector<HTMLElement>(`section[data-slide-index="${clamped}"]`);
      const top = neighbor ? neighbor.offsetTop : (clamped - windowStartRef.current) * h;
      track.scrollTo({ top, behavior: 'smooth' });
      return;
    }

    autoScrollTargetRef.current = null;
    if (clamped === cur) {
      syncTrackScrollTo(clamped, windowStartRef.current);
      return;
    }
    const nextOrigin =
      clamped < windowStartRef.current || clamped > windowStartRef.current + WINDOW_SPAN
        ? calcWindowStart(clamped, total)
        : windowStartRef.current;
    activeIndexRef.current = clamped;
    lastReportedIndexRef.current = clamped;
    pendingScrollIndexRef.current = clamped;
    setActiveIndex(clamped);
    if (nextOrigin !== windowStartRef.current) {
      setWindowStart(nextOrigin);
    }
    onNavigateRef.current(clamped);
  }, [markManualNavigated, syncTrackScrollTo]);

  const go = useCallback((delta: number) => {
    const total = itemsLenRef.current;
    if (total === 0) return;
    const next = Math.max(0, Math.min(targetIndexRef.current + delta, total - 1));
    goTo(next, 'manual');
  }, [goTo]);

  const handleTrackScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const track = trackRef.current;
      const total = itemsLenRef.current;
      if (!track || total === 0) return;
      const h = getTrackHeight(track);
      if (h <= 0) return;
      const local = Math.round(track.scrollTop / h);
      const nearest = Math.max(0, Math.min(windowStartRef.current + local, total - 1));
      if (nearest !== activeIndexRef.current) {
        const autoTarget = autoScrollTargetRef.current;
        const now = Date.now();
        const isAuto =
          (autoTarget !== null && now < autoTarget.until) ||
          now < ignoreScrollUntilRef.current;
        if (autoTarget !== null && nearest === autoTarget.target) {
          autoScrollTargetRef.current = null;
        }
        if (!isAuto) {
          markManualNavigated();
        }
        activeIndexRef.current = nearest;
        targetIndexRef.current = nearest;
        lastReportedIndexRef.current = nearest;
        setActiveIndex(nearest);
        onNavigateRef.current(nearest);
      }
    });
  }, [markManualNavigated]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const onWheel = (e: WheelEvent) => {
      if (activeSheet !== null || isZoomed) return;
      if (Math.abs(e.deltaY) < 4) return;
      e.preventDefault();
      const now = Date.now();
      if (now < wheelLockUntilRef.current) return;
      wheelLockUntilRef.current = now + 380;
      go(e.deltaY > 0 ? 1 : -1);
    };
    track.addEventListener('wheel', onWheel, { passive: false });
    return () => track.removeEventListener('wheel', onWheel);
  }, [activeSheet, isZoomed, go]);

  const isVideo = activeItem?.type === 'video';
  const hasMultiple = items.length > 1;
  useEffect(() => {
    if (!slideshow || isVideo || activeSheet !== null || isZoomed || !hasMultiple) return;
    const timer = setInterval(() => {
      const total = itemsLenRef.current;
      if (total <= 1) return;
      const next = activeIndexRef.current >= total - 1 ? 0 : activeIndexRef.current + 1;
      goTo(next);
    }, SLIDESHOW_MS);
    return () => clearInterval(timer);
  }, [slideshow, isVideo, activeSheet, isZoomed, hasMultiple, goTo]);

  const handleVideoSlideshowEnded = useCallback(() => {
    const total = itemsLenRef.current;
    if (!slideshow || total <= 1) return;
    const next = activeIndexRef.current >= total - 1 ? 0 : activeIndexRef.current + 1;
    goTo(next);
  }, [slideshow, goTo]);

  const handleVideoTime = useCallback((current: number, duration: number) => {
    setProgress({ current, duration: Number.isFinite(duration) ? duration : 0 });
  }, []);

  const handleAutoplayMuted = useCallback(() => {
    setMuted(true);
    setAutoplayMutedHint(true);
  }, []);

  const handleVideoEl = useCallback((el: HTMLVideoElement | null) => {
    activeVideoRef.current = el;
  }, []);

  const noopZoomChange = useCallback(() => {}, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableEvent(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (activeSheet !== null) setActiveSheet(null);
        else {
          dismissLikeHint();
          dismissCommentHint();
          onClose();
        }
        return;
      }
      if (activeSheet !== null) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        e.preventDefault();
        dismissCommentHint();
        go(1);
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        e.preventDefault();
        dismissCommentHint();
        go(-1);
      } else if (e.key === ' ') {
        if (activeItem?.type === 'video') {
          e.preventDefault();
          dismissCommentHint();
          setPaused(p => !p);
        }
      } else if (e.key === 'm' || e.key === 'M') {
        if (activeItem?.type === 'video') {
          dismissCommentHint();
          const next = !muted;
          setMuted(next);
          if (!next) setAutoplayMutedHint(false);
          if (activeVideoRef.current) activeVideoRef.current.muted = next;
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeSheet, activeItem?.type, go, muted, onClose, dismissLikeHint, dismissCommentHint]);

  const applyLike = useCallback(async (
    item: MediaItem,
    forceLikeOnly = false,
    burstCoords?: { x: number; y: number },
  ) => {
    dismissLikeHint();
    dismissCommentHint();
    const prevLiked = !!item.liked;
    if (forceLikeOnly && prevLiked) {
      if (burstCoords) {
        triggerLikeFaceOrFallback(item.id, burstCoords);
      }
      return;
    }
    if (likePendingRef.current.has(item.id)) return;

    const nextLiked = !prevLiked;
    likePendingRef.current.add(item.id);
    activeLikedRef.current = nextLiked;

    if (nextLiked) {
      triggerLikeFaceOrFallback(item.id, burstCoords);
    } else {
      cancelLikeFace();
      if (likePopTimerRef.current) {
        clearTimeout(likePopTimerRef.current);
        likePopTimerRef.current = null;
      }
      setLikePopId(null);
    }

    onLikeToggle(item.id, nextLiked);
    setDetailMap(prev => prev[item.id]
      ? { ...prev, [item.id]: { ...prev[item.id], liked: nextLiked, likeCount: Math.max(0, (prev[item.id].likeCount ?? 0) + (nextLiked ? 1 : -1)) } }
      : prev);

    try {
      const res = await api.toggleLike(item.id);
      if (res.liked !== nextLiked) {
        activeLikedRef.current = res.liked;
        if (!res.liked) cancelLikeFace();
        onLikeToggle(item.id, res.liked);
        setDetailMap(prev => prev[item.id]
          ? { ...prev, [item.id]: { ...prev[item.id], liked: res.liked, likeCount: Math.max(0, (prev[item.id].likeCount ?? 0) + (res.liked ? 1 : -1)) } }
          : prev);
      }
    } catch {
      activeLikedRef.current = prevLiked;
      if (!prevLiked) cancelLikeFace();
      onLikeToggle(item.id, prevLiked);
      setDetailMap(prev => prev[item.id]
        ? { ...prev, [item.id]: { ...prev[item.id], liked: prevLiked, likeCount: Math.max(0, (prev[item.id].likeCount ?? 0) + (prevLiked ? 1 : -1)) } }
        : prev);
      showToast('좋아요를 반영하지 못했어요');
    } finally {
      likePendingRef.current.delete(item.id);
    }
  }, [onLikeToggle, dismissLikeHint, dismissCommentHint, triggerLikeFaceOrFallback, cancelLikeFace]);

  const handleFavorite = useCallback(async () => {
    if (!activeItem || favPendingRef.current.has(activeItem.id)) return;
    const prevFav = !!activeItem.favorited;
    const nextFav = !prevFav;
    favPendingRef.current.add(activeItem.id);
    onFavoriteToggle(activeItem.id, nextFav);
    setDetailMap(prev => prev[activeItem.id] ? { ...prev, [activeItem.id]: { ...prev[activeItem.id], favorited: nextFav } } : prev);
    try {
      const res = await api.toggleFavorite(activeItem.id);
      if (res.favorited !== nextFav) {
        onFavoriteToggle(activeItem.id, res.favorited);
        setDetailMap(prev => prev[activeItem.id] ? { ...prev, [activeItem.id]: { ...prev[activeItem.id], favorited: res.favorited } } : prev);
      }
    } catch {
      onFavoriteToggle(activeItem.id, prevFav);
      setDetailMap(prev => prev[activeItem.id] ? { ...prev, [activeItem.id]: { ...prev[activeItem.id], favorited: prevFav } } : prev);
      showToast('즐겨찾기를 반영하지 못했어요');
    } finally {
      favPendingRef.current.delete(activeItem.id);
    }
  }, [activeItem, onFavoriteToggle]);

  const handleSingleTap = useCallback(() => {
    setChromeHidden(h => !h);
  }, []);

  const handleDoubleTap = useCallback((x: number, y: number) => {
    if (activeItem) {
      void applyLike(activeItem, true, { x, y });
    }
  }, [activeItem, applyLike]);

  const handleUnmute = useCallback(() => {
    setMuted(false);
    setAutoplayMutedHint(false);
    const v = activeVideoRef.current;
    if (v) {
      v.muted = false;
      if (v.paused && !paused) v.play().catch(() => {});
    }
  }, [paused]);

  const handleToggleMute = useCallback(() => {
    const next = !muted;
    setMuted(next);
    if (!next) setAutoplayMutedHint(false);
    const v = activeVideoRef.current;
    if (v) {
      v.muted = next;
      if (!next && v.paused && !paused) v.play().catch(() => {});
    }
  }, [muted, paused]);

  const handleSeek = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const v = activeVideoRef.current;
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const targetTime = ratio * v.duration;
    if (targetTime < v.currentTime) {
      lastManualBackSeekRef.current = Date.now();
    }
    v.currentTime = targetTime;
    setProgress({ current: v.currentTime, duration: v.duration });
  }, []);

  // 영상을 처음부터 다시 재생 (멈춰 있었으면 재생까지)
  const handleRestart = useCallback(() => {
    const v = activeVideoRef.current;
    if (!v) return;
    lastManualBackSeekRef.current = Date.now();
    v.currentTime = 0;
    setProgress(p => ({ ...p, current: 0 }));
    setPaused(false);
    v.play().catch(() => {});
  }, []);

  const toggleScope = useCallback(async (key: 'shared' | 'externalShared') => {
    if (!activeItem || !scope || scopeBusy) return;
    const next = !scope[key];
    setScopeBusy(key);
    setScopeErr(null);
    try {
      const res = await api.setFamilyScope(activeItem.id, { [key]: next });
      setScope({ linked: true, shared: res.shared, externalShared: res.externalShared });
    } catch (e) {
      setScopeErr(e instanceof Error ? e.message : '변경하지 못했어요');
    } finally {
      setScopeBusy(null);
    }
  }, [activeItem, scope, scopeBusy]);

  const canEdit = !!activeItem && (activeItem.uploaderId === user.id || isMaster);

  const startDateEdit = useCallback(() => {
    if (!activeItem) return;
    setDateValue((activeItem.createdAt || '').slice(0, 16).replace(' ', 'T'));
    setEditingDate(true);
  }, [activeItem]);

  const saveDateEdit = useCallback(async () => {
    if (!activeItem || !dateValue || savingDate) return;
    const newDate = dateValue.replace('T', ' ');
    setSavingDate(true);
    try {
      const result = await api.updateMediaDate(activeItem.id, newDate);
      setDetailMap(prev => prev[activeItem.id] ? { ...prev, [activeItem.id]: { ...prev[activeItem.id], createdAt: result.createdAt } } : prev);
      await onDateChange(activeItem.id, result.createdAt);
      setEditingDate(false);
    } catch {
      showToast('날짜를 수정하지 못했어요');
    } finally {
      setSavingDate(false);
    }
  }, [activeItem, dateValue, savingDate, onDateChange]);

  const handleConfirmDelete = useCallback(async () => {
    if (!activeItem || deleting) return;
    setDeleting(true);
    try {
      await onDelete(activeItem.id);
      setConfirmDelete(false);
      setActiveSheet(null);
    } catch {
      showToast('삭제하지 못했어요');
    } finally {
      setDeleting(false);
    }
  }, [activeItem, deleting, onDelete]);

  const handleCommentCount = useCallback((count: number) => {
    if (!activeItem) return;
    setDetailMap(prev => prev[activeItem.id] ? { ...prev, [activeItem.id]: { ...prev[activeItem.id], commentCount: count } } : prev);
    onCommentCountChange?.(activeItem.id, count);
  }, [activeItem, onCommentCountChange]);

  const toggleFullscreen = useCallback(() => {
    const el = rootRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      el.requestFullscreen?.().catch(() => {});
    }
  }, []);

  const eventCaption = useMemo(() => {
    const dk = (activeItem?.createdAt || '').slice(0, 10);
    if (!dk) return null;
    const e = events.find(ev => dk >= ev.startDate && dk <= ev.endDate);
    if (!e) return null;
    if (e.startDate === e.endDate) return { text: e.title, color: e.color };
    const day = Math.floor((new Date(dk + 'T00:00:00').getTime() - new Date(e.startDate + 'T00:00:00').getTime()) / 86400000) + 1;
    return { text: `${e.title} ${day}일차`, color: e.color };
  }, [activeItem?.createdAt, events]);

  const progressPct = progress.duration > 0 ? Math.min(100, (progress.current / progress.duration) * 100) : 0;

  if (!activeItem) return null;

  const uploaderName = activeItem.uploaderName || '';
  const dateTimeText = formatDateTime(activeItem);
  const isCommentSparkling = commentSparkleItemId === activeItem.id;
  const isLikeFaceActive = likeFace !== null && likeFace.itemId === activeItem.id && !!activeItem.liked;
  const isLikeFaceIn = isLikeFaceActive && likeFace.phase === 'in';
  const isLikeHintVisible = likeHint !== null && likeHint.itemId === activeItem.id;
  const isCommentHintVisible = commentHint !== null && commentHint.itemId === activeItem.id;
  const viewers = activeItem.viewers ?? [];
  const downloaders = activeItem.downloaders ?? [];
  const shareCount = activeItem.shareCount ?? 0;

  const visibleSlides: ReactNode[] = [];
  for (let i = renderStart; i <= renderEnd; i++) {
    const slideItem = items[i];
    if (!slideItem) continue;
    const near = Math.abs(i - effectiveIndex) <= WINDOW;
    const isPeekCurrent = swipeHintVisible && i === effectiveIndex;
    const isPeekNext = swipeHintVisible && i === effectiveIndex + 1;
    visibleSlides.push(
      <section
        key={slideItem.id}
        ref={i === effectiveIndex ? activeSlideRef : undefined}
        data-slide-index={i}
        className={`${styles.slide} ${isPeekCurrent ? styles.slidePeekCurrent : ''} ${isPeekNext ? styles.slidePeekNext : ''} ${(isPeekCurrent || isPeekNext) && isIntroSwipeHint ? styles.slidePeekOnce : ''}`}
      >
        {isPeekNext && (
          <>
            <img
              src={api.thumbUrl(slideItem.id, slideItem.filename)}
              alt=""
              aria-hidden="true"
              className={styles.peekBackdrop}
              draggable={false}
            />
            <div className={`${styles.peekEdge} ${isIntroSwipeHint ? styles.peekEdgeOnce : ''}`} aria-hidden="true" />
          </>
        )}
        {near && (
          <div className={styles.mediaFrame}>
            {slideItem.type === 'video' ? (
              <VideoSlide
                item={slideItem}
                active={i === effectiveIndex}
                canPreload={activeReady}
                onReady={i === effectiveIndex ? markActiveReady : undefined}
                muted={muted}
                paused={paused && i === effectiveIndex}
                // 시트가 열려 있는 동안은 되풀이해서 'ended'(다음 장)가 안 나게 한다 — 닫으면 끝까지 재생한 뒤 이어서 넘어간다
                loop={!slideshow || activeSheet !== null}
                onEnded={handleVideoSlideshowEnded}
                onCycleEnd={i === effectiveIndex ? handleVideoCycleEnd : undefined}
                onTime={i === effectiveIndex ? handleVideoTime : undefined}
                onAutoplayMuted={handleAutoplayMuted}
                onSingleTap={handleSingleTap}
                onDoubleTap={handleDoubleTap}
                onVideoEl={i === effectiveIndex ? handleVideoEl : undefined}
              />
            ) : (
              <PhotoSlide
                item={slideItem}
                active={i === effectiveIndex}
                canLoadHighRes={activeReady}
                onReady={i === effectiveIndex ? markActiveReady : undefined}
                onSingleTap={handleSingleTap}
                onDoubleTap={handleDoubleTap}
                onZoomChange={i === effectiveIndex ? setIsZoomed : noopZoomChange}
              />
            )}
          </div>
        )}
      </section>
    );
  }

  return (
    <div ref={rootRef} className={styles.root} data-no-tab-swipe="">
      {/* 위쪽 바: 닫기 ✕ + 올린이/날짜 + (관리자 공유설정) + (관리자 한 줄 기록) */}
      <header className={`${styles.topBar} ${chromeHidden ? styles.topHidden : ''}`}>
        <div className={styles.topBarRow}>
          <button type="button" className={styles.closeBtn} onClick={() => { dismissLikeHint(); dismissCommentHint(); onClose(); }} aria-label="닫기">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>

          <div className={styles.topMeta}>
            <div
              className={styles.topAvatar}
              style={(!activeItem.uploaderImage || avatarErr) ? { backgroundColor: avatarColor(activeItem.uploaderId) } : undefined}
            >
              {activeItem.uploaderImage && !avatarErr ? (
                <img src={activeItem.uploaderImage} alt="" onError={() => setAvatarErr(true)} />
              ) : (
                <span aria-hidden="true">{avatarInitial(uploaderName)}</span>
              )}
            </div>
            <div className={styles.topMetaText}>
              <span className={styles.topUploader} title={uploaderName}>{uploaderName || '…'}</span>
              <div className={styles.topSubRow}>
                {canEdit ? (
                  <button
                    type="button"
                    className={styles.topDateBtn}
                    onClick={() => { startDateEdit(); setActiveSheet('more'); }}
                    title="날짜 수정"
                  >
                    <span>{dateTimeText || '—'}</span>
                  </button>
                ) : (
                  <span className={styles.topDate}>{dateTimeText || '—'}</span>
                )}
                {(slideshow || initialSlideshow) && (
                  <span className={styles.topCounter}>· {effectiveIndex + 1}/{items.length}</span>
                )}
              </div>
            </div>
          </div>

          {isMaster && (
            <button
              type="button"
              className={styles.shareSettingsBtn}
              onClick={() => setActiveSheet('share')}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="9" />
                <path d="M3.2 9.2h17.6M3.2 14.8h17.6" />
                <path d="M12 3c-2.4 2.5-3.6 5.5-3.6 9s1.2 6.5 3.6 9c2.4-2.5 3.6-5.5 3.6-9S14.4 5.5 12 3z" />
              </svg>
              <span>공유설정</span>
            </button>
          )}
        </div>

        {/* 통합 정보 칸: 사진 한 줄 기록 (관리자: 편집 시트, 비관리자: 글이 있을 때만 읽기 전용·누르면 펼침) */}
        {(() => {
          const noteInfo = noteMap[activeItem.id];
          const noteText = noteInfo?.text ?? null;
          if (canNote) {
            if (noteInfo?.unavailable) return null;
            const waitingForKnownNote = noteInfo === undefined && !!activeItem.hasNote;
            return (
              <div className={styles.topInfoBox}>
                <button
                  type="button"
                  className={`${styles.infoRow} ${styles.infoNoteRow} ${
                    noteText ? styles.infoNoteRowFilled : styles.infoRowEmpty
                  }`}
                  onClick={() => setActiveSheet('note')}
                  aria-label={noteText ? '한 줄 기록 편집' : '한 줄 남기기'}
                >
                  <span className={styles.infoNoteIcon} aria-hidden="true">✎</span>
                  {noteText ? (
                    <span className={styles.infoNoteText}>{noteText}</span>
                  ) : waitingForKnownNote ? (
                    <span className={styles.infoNotePlaceholder}>불러오는 중...</span>
                  ) : (
                    <span className={styles.infoNotePlaceholder}>한 줄 남기기</span>
                  )}
                </button>
              </div>
            );
          }

          if (!noteText) return null;
          return (
            <div className={styles.topInfoBox}>
              <button
                type="button"
                className={`${styles.infoRow} ${styles.infoNoteRow} ${styles.infoNoteRowFilled} ${
                  captionExpanded ? styles.infoNoteRowExpanded : ''
                }`}
                onClick={() => setCaptionExpanded(v => !v)}
                aria-expanded={captionExpanded}
                aria-label={captionExpanded ? '한 줄 기록 접기' : '한 줄 기록 전체 보기'}
                onTouchMove={(e) => {
                  if (captionExpanded && e.currentTarget.scrollHeight > e.currentTarget.clientHeight) {
                    e.stopPropagation();
                  }
                }}
                onWheel={(e) => {
                  if (captionExpanded && e.currentTarget.scrollHeight > e.currentTarget.clientHeight) {
                    e.stopPropagation();
                  }
                }}
              >
                <span className={styles.infoNoteIcon} aria-hidden="true">✎</span>
                <span
                  className={`${styles.infoNoteText} ${
                    captionExpanded ? styles.infoNoteTextExpanded : ''
                  }`}
                >
                  {noteText}
                </span>
              </button>
            </div>
          );
        })()}
      </header>

      {/* 세로 스냅 트랙 (현재 장 ±3 section만 렌더 + 위·아래 spacer로 스크롤 위치 유지) */}
      <div
        ref={trackRef}
        className={`${styles.track} ${isZoomed || activeSheet !== null ? styles.trackLocked : ''}`}
        onScroll={handleTrackScroll}
        onTouchStart={() => {
          touchingRef.current = true;
          autoScrollTargetRef.current = null;
          ignoreScrollUntilRef.current = 0;
          dismissLikeHint();
          dismissCommentHint();
        }}
        onTouchEnd={() => { touchingRef.current = false; }}
        onTouchCancel={() => { touchingRef.current = false; }}
        onPointerDown={() => {
          autoScrollTargetRef.current = null;
          ignoreScrollUntilRef.current = 0;
          dismissLikeHint();
          dismissCommentHint();
        }}
      >
        <div
          className={styles.spacer}
          style={{ height: topSlots > 0 ? `${topSlots * 100}%` : 0 }}
          aria-hidden="true"
        />
        {visibleSlides}
        <div
          className={styles.spacer}
          style={{ height: bottomSlots > 0 ? `${bottomSlots * 100}%` : 0 }}
          aria-hidden="true"
        />
      </div>

      {/* 첫 실행 넘김 안내 (4중 쉐브론 물결 + 빼꼼 미리보기) */}
      {swipeHintVisible && (
        <div
          className={`${styles.swipeHint} ${isIntroSwipeHint ? styles.swipeHintIntro : ''} ${isVideo && (!chromeHidden || autoplayMutedHint) ? styles.swipeHintAboveVideo : ''}`}
          role="status"
          aria-live="polite"
        >
          <div className={styles.swipeHintInner}>
            <span className={styles.swipeHintText}>
              {desktopInput
                ? '아래로 스크롤하면 다음'
                : nextItem?.type === 'video'
                  ? '위로 넘기면 다음 영상'
                  : '위로 넘기면 다음 사진'}
            </span>
            {desktopInput && (
              <span className={styles.swipeHintSub}>마우스 휠 · ↓ 키</span>
            )}
            <div className={styles.swipeChevrons} aria-hidden="true">
              {[0, 1, 2, 3].map(n => (
                <svg
                  key={n}
                  className={`${styles.swipeChevron} ${isIntroSwipeHint ? styles.swipeChevronOnce : ''}`}
                  viewBox="0 0 26 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M5 12.5 13 5.5 21 12.5" />
                </svg>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 일시정지 중앙 재생 버튼 (영상) */}
      {isVideo && paused && (
        <button
          type="button"
          className={styles.playCenterBadge}
          onClick={() => setPaused(false)}
          aria-label="재생"
        >
          <svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor">
            <path d="M8 5v14l11-7z" />
          </svg>
        </button>
      )}

      {/* 영상 하단 컨트롤 + 음소거 해제 버튼 */}
      {isVideo && (
        <>
          <div className={`${styles.videoControls} ${chromeHidden && !autoplayMutedHint ? styles.topHidden : ''} ${chromeHidden && autoplayMutedHint ? styles.videoControlsLow : ''}`}>
            {autoplayMutedHint && muted ? (
              <button type="button" className={styles.unmuteBtn} onClick={handleUnmute}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M11 5 6 9H3v6h3l5 4V5z" />
                  <path d="m23 9-6 6M17 9l6 6" />
                </svg>
                <span>음소거 해제</span>
              </button>
            ) : !chromeHidden ? (
              <>
                <button
                  type="button"
                  className={styles.videoCtrlBtn}
                  onClick={() => setPaused(p => !p)}
                  aria-label={paused ? '재생' : '일시정지'}
                >
                  {paused ? (
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
                  ) : (
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z" /></svg>
                  )}
                </button>
                <button
                  type="button"
                  className={styles.videoCtrlBtn}
                  onClick={handleRestart}
                  aria-label="처음부터 재생"
                  title="처음부터 재생"
                >
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h2.4v14H6z" /><path d="M19.5 5v14L9.5 12z" /></svg>
                </button>
                <button
                  type="button"
                  className={styles.videoCtrlBtn}
                  onClick={handleToggleMute}
                  aria-label={muted ? '음소거 해제' : '음소거'}
                >
                  {muted ? (
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M11 5 6 9H3v6h3l5 4V5z" /><path d="m23 9-6 6M17 9l6 6" />
                    </svg>
                  ) : (
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M11 5 6 9H3v6h3l5 4V5z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" />
                    </svg>
                  )}
                </button>
                {progress.duration > 0 && (
                  <span className={styles.videoTime}>
                    {formatTime(progress.current)} / {formatTime(progress.duration)}
                  </span>
                )}
              </>
            ) : null}
          </div>

          <div
            className={`${styles.progressHit} ${chromeHidden ? styles.progressChromeHidden : ''}`}
            onPointerDown={handleSeek}
            role="slider"
            aria-label="영상 재생 위치"
            aria-valuemin={0}
            aria-valuemax={Math.round(progress.duration)}
            aria-valuenow={Math.round(progress.current)}
          >
            <div className={styles.progressTrack}>
              <span className={styles.progressFill} style={{ width: `${progressPct}%` }} />
            </div>
          </div>
        </>
      )}

      {/* 더블탭 하트/설이 얼굴 애니메이션 */}
      {heartBursts.map(b => (
        <div key={b.id} className={styles.heartBurst} style={{ left: b.x, top: b.y }} aria-hidden="true">
          <svg width="86" height="86" viewBox="0 0 24 24" fill="currentColor">
            <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78L12 21.23l8.84-8.84a5.5 5.5 0 0 0 0-7.78z" />
          </svg>
        </div>
      ))}
      {likeFaceBurst && (
        <div
          key={likeFaceBurst.id}
          className={`${styles.likeFaceBurst} ${likeFaceBurst.phase === 'out' ? styles.likeFaceBurstOut : styles.likeFaceBurstIn}`}
          style={{ left: likeFaceBurst.x, top: likeFaceBurst.y }}
          aria-hidden="true"
        >
          <LikeFaceCircle
            loaded={likeFaceBurst.loaded}
            className={styles.likeFaceBurstCircle}
            onError={cancelLikeFace}
          />
        </div>
      )}

      {/* 오른쪽 세로 버튼 열: 좋아요 · 댓글 */}
      <aside
        className={`${styles.actions} ${chromeHidden ? styles.actionsHidden : ''}`}
        onWheel={e => e.stopPropagation()}
        aria-label="반응"
      >
        {/* 1. 좋아요 */}
        <div className={styles.railItem}>
          <button
            type="button"
            className={`${styles.railBtn} ${activeItem.liked ? styles.likedBtn : ''} ${likePopId === activeItem.id ? styles.likePop : ''}`}
            onClick={() => applyLike(activeItem, false)}
            aria-label="좋아요"
            aria-pressed={!!activeItem.liked}
          >
            <span className={styles.railIcon}>
              <svg
                className={`${styles.railHeartIcon} ${isLikeFaceIn ? styles.railHeartHidden : ''}`}
                width="22"
                height="22"
                viewBox="0 0 24 24"
                fill={activeItem.liked ? 'currentColor' : 'none'}
                stroke="currentColor"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78L12 21.23l8.84-8.84a5.5 5.5 0 0 0 0-7.78z" />
              </svg>
              {isLikeFaceActive && likeFace && (
                <span
                  key={likeFace.seq}
                  className={`${styles.likeFaceRail} ${likeFace.phase === 'out' ? styles.likeFaceRailOut : styles.likeFaceRailIn}`}
                  aria-hidden="true"
                >
                  <LikeFaceCircle
                    loaded={likeFace.loaded}
                    className={styles.likeFaceRailCircle}
                    onError={cancelLikeFace}
                  />
                </span>
              )}
            </span>
            <span className={styles.railLabel}>{activeItem.likeCount ?? 0}</span>
          </button>

          {isLikeHintVisible && likeHint && (
            <button
              type="button"
              className={styles.likeHintBubble}
              onClick={dismissLikeHint}
              aria-label="좋아요 누르면 설이 얼굴이 떠요"
            >
              <LikeFaceCircle
                loaded={likeHint.loaded}
                className={styles.likeHintFace}
                onError={dismissLikeHint}
              />
              <span className={styles.likeHintText}>좋아요 누르면 설이 얼굴이 떠요</span>
            </button>
          )}
        </div>

        {/* 2. 댓글 */}
        <div className={styles.railItem} ref={commentRailItemRef}>
          <button
            type="button"
            className={`${styles.railBtn} ${isCommentSparkling ? styles.commentSparkle : ''}`}
            onClick={openComments}
            aria-label="댓글"
          >
            <span className={styles.railIcon}>
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5.5 4h13A2.5 2.5 0 0 1 21 6.5v8.5a2.5 2.5 0 0 1-2.5 2.5H8.2L3.8 21a.5.5 0 0 1-.8-.4V6.5A2.5 2.5 0 0 1 5.5 4z" />
                <path d="M7.5 9h9" />
                <path d="M7.5 12.8h6.2" />
              </svg>
              {isCommentSparkling && (
                <>
                  <svg className={`${styles.sparkleDot} ${styles.sparkle1}`} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <path d="M8 0l2 6 6 2-6 2-2 6-2-6-6-2 6-2z" />
                  </svg>
                  <svg className={`${styles.sparkleDot} ${styles.sparkle2}`} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <path d="M8 0l2 6 6 2-6 2-2 6-2-6-6-2 6-2z" />
                  </svg>
                  <svg className={`${styles.sparkleDot} ${styles.sparkle3}`} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <path d="M8 0l2 6 6 2-6 2-2 6-2-6-6-2 6-2z" />
                  </svg>
                </>
              )}
            </span>
            <span className={styles.railLabel}>{activeItem.commentCount ?? 0}</span>
          </button>

          {isCommentHintVisible && commentHint && (
            <button
              type="button"
              className={`${styles.likeHintBubble} ${!commentHint.loaded ? styles.likeHintBubbleNoFace : ''}`}
              onClick={openComments}
              aria-label="댓글을 많이 남겨주세요"
            >
              {commentHint.loaded && (
                <LikeFaceCircle
                  loaded={commentHint.loaded}
                  className={styles.likeHintFace}
                  onError={clearCommentHintFace}
                />
              )}
              <span className={styles.likeHintText}>댓글을 많이 남겨주세요</span>
            </button>
          )}
        </div>
      </aside>

      {/* 아래쪽 액션 바: 저장 · 다운로드 · 슬라이드쇼 · 더보기 */}
      <nav
        className={`${styles.bottomBar} ${chromeHidden ? styles.bottomHidden : ''}`}
        aria-label="미디어 작업"
      >
        <div className={styles.bottomBarInner}>
          <button
            type="button"
            className={`${styles.bottomBtn} ${activeItem.favorited ? styles.bottomBtnFav : ''}`}
            onClick={handleFavorite}
            aria-label={activeItem.favorited ? '즐겨찾기 해제' : '즐겨찾기'}
            aria-pressed={!!activeItem.favorited}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill={activeItem.favorited ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
              <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
            </svg>
            <span className={styles.bottomLabel}>즐겨찾기</span>
          </button>

          <a
            href={api.downloadUrl(activeItem.id)}
            download
            className={styles.bottomBtn}
            aria-label="다운로드"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <path d="M7 10.5 12 15.5 17 10.5M12 15.5V3" />
            </svg>
            <span className={styles.bottomLabel}>다운로드</span>
          </a>

          <button
            type="button"
            className={`${styles.bottomBtn} ${slideshow ? styles.bottomBtnActive : ''}`}
            onClick={() => setSlideshow(s => !s)}
            aria-label={slideshow ? '자동재생 정지' : '자동재생'}
            aria-pressed={slideshow}
          >
            {slideshow ? (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                <rect x="6" y="4" width="4" height="16" rx="1" />
                <rect x="14" y="4" width="4" height="16" rx="1" />
              </svg>
            ) : (
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                <polygon points="6 4 20 12 6 20 6 4" />
              </svg>
            )}
            <span className={styles.bottomLabel}>{slideshow ? '정지' : '자동재생'}</span>
          </button>

          <button
            type="button"
            className={styles.bottomBtn}
            onClick={() => setActiveSheet('more')}
            aria-label="더보기"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
              <circle cx="5" cy="12" r="2" />
              <circle cx="12" cy="12" r="2" />
              <circle cx="19" cy="12" r="2" />
            </svg>
            <span className={styles.bottomLabel}>더보기</span>
          </button>
        </div>
      </nav>

      {/* 댓글 시트 */}
      {activeSheet === 'comments' && (
        <div className={styles.sheetBackdrop} onClick={closeSheet}>
          <section
            className={styles.sheet}
            role="dialog"
            aria-label="댓글"
            onClick={e => e.stopPropagation()}
          >
            <div className={styles.sheetHandle} />
            <div className={styles.sheetHeader}>
              <h2 className={styles.sheetTitle}>댓글 {activeItem.commentCount ?? 0}</h2>
              <button type="button" className={styles.sheetCloseBtn} onClick={closeSheet} aria-label="댓글 닫기">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className={styles.commentsSheetBody}>
              <Comments mediaId={activeItem.id} user={user} onCountChange={handleCommentCount} />
            </div>
          </section>
        </div>
      )}

      {/* 더보기 시트 */}
      {activeSheet === 'more' && (
        <div className={styles.sheetBackdrop} onClick={closeSheet}>
          <section
            className={styles.sheet}
            role="dialog"
            aria-label="상세 정보"
            onClick={e => e.stopPropagation()}
          >
            <div className={styles.sheetHandle} />
            <div className={styles.sheetHeader}>
              <h2 className={styles.sheetTitle}>상세 정보</h2>
              <button type="button" className={styles.sheetCloseBtn} onClick={closeSheet} aria-label="닫기">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className={styles.moreSheetBody}>
              {eventCaption && (
                <div
                  className={styles.eventChip}
                  style={{ color: eventCaption.color, background: eventCaption.color + '22' }}
                >
                  {eventCaption.text}
                </div>
              )}

              <div className={styles.infoCard}>
                <div className={styles.uploaderInfoRow}>
                  <div
                    className={styles.sheetAvatar}
                    style={(!activeItem.uploaderImage || avatarErr) ? { backgroundColor: avatarColor(activeItem.uploaderId) } : undefined}
                  >
                    {activeItem.uploaderImage && !avatarErr ? (
                      <img src={activeItem.uploaderImage} alt="" onError={() => setAvatarErr(true)} />
                    ) : (
                      <span>{avatarInitial(uploaderName)}</span>
                    )}
                  </div>
                  <div className={styles.uploaderText}>
                    <div className={styles.uploaderName}>{uploaderName}</div>
                    <div className={styles.uploadSub}>
                      <span>{dateTimeText}</span>
                    </div>
                  </div>
                  {canEdit && !editingDate && (
                    <button type="button" className={styles.editInlineBtn} onClick={startDateEdit}>
                      날짜 편집
                    </button>
                  )}
                </div>

                {editingDate && (
                  <div className={styles.metaEditForm}>
                    <input
                      type="datetime-local"
                      value={dateValue}
                      onChange={e => setDateValue(e.target.value)}
                      className={styles.metaInput}
                    />
                    <div className={styles.metaEditActions}>
                      <button
                        type="button"
                        onClick={() => setEditingDate(false)}
                        disabled={savingDate}
                        className={styles.metaCancelBtn}
                      >
                        취소
                      </button>
                      <button
                        type="button"
                        onClick={saveDateEdit}
                        disabled={savingDate || !dateValue}
                        className={styles.metaSaveBtn}
                      >
                        {savingDate ? '저장 중...' : '저장'}
                      </button>
                    </div>
                  </div>
                )}

                {activeItem.originalName && (
                  <div className={styles.fileMeta}>
                    {activeItem.originalName}
                    {activeItem.type === 'video' && activeItem.duration ? ` · ${formatTime(activeItem.duration)}` : ''}
                  </div>
                )}
              </div>

              {(viewers.length > 0 || downloaders.length > 0 || shareCount > 0) && (
                <div className={styles.peopleCard}>
                  {viewers.length > 0 && (
                    <div className={styles.peopleRow}>
                      <Icon name="eye" size={15} className={styles.peopleIcon} />
                      <div>
                        <span className={styles.peopleLabel}>본 사람</span>
                        <span>{viewers.map(v => v.name).join(', ')}</span>
                      </div>
                    </div>
                  )}
                  {downloaders.length > 0 && (
                    <div className={styles.peopleRow}>
                      <Icon name="download" size={15} className={styles.peopleIcon} />
                      <div>
                        <span className={styles.peopleLabel}>다운로드</span>
                        <span>{downloaders.map(d => d.name).join(', ')}</span>
                      </div>
                    </div>
                  )}
                  {shareCount > 0 && (
                    <div className={styles.peopleRow}>
                      <Icon name="users" size={15} className={styles.peopleIcon} />
                      <div>
                        <span className={styles.peopleLabel}>공유</span>
                        <span>{shareCount}회</span>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {typeof document !== 'undefined' && document.fullscreenEnabled && (
                <button type="button" className={styles.sheetActionRow} onClick={toggleFullscreen}>
                  <span>{isFullscreen ? '전체화면 나가기' : '전체화면 보기'}</span>
                </button>
              )}

              {canEdit && (
                confirmDelete ? (
                  <div className={styles.deleteConfirmBox}>
                    <div className={styles.deleteConfirmText}>
                      이 {activeItem.type === 'video' ? '영상을' : '사진을'} 정말 삭제할까요? 되돌릴 수 없어요.
                    </div>
                    <div className={styles.deleteConfirmActions}>
                      <button
                        type="button"
                        className={styles.confirmCancelBtn}
                        onClick={() => setConfirmDelete(false)}
                        disabled={deleting}
                      >
                        취소
                      </button>
                      <button
                        type="button"
                        className={styles.confirmDangerBtn}
                        onClick={handleConfirmDelete}
                        disabled={deleting}
                      >
                        {deleting ? '삭제 중...' : '삭제'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className={styles.sheetDangerBtn}
                    onClick={() => setConfirmDelete(true)}
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                    </svg>
                    <span>삭제</span>
                  </button>
                )
              )}
            </div>
          </section>
        </div>
      )}

      {/* 공유설정 시트 — 관리자 전용 (기존 Lightbox의 family-scope UI) */}
      {isMaster && activeSheet === 'share' && (
        <div className={styles.sheetBackdrop} onClick={closeSheet}>
          <section
            className={styles.sheet}
            role="dialog"
            aria-label="공유 범위"
            onClick={e => e.stopPropagation()}
          >
            <div className={styles.sheetHandle} />
            <div className={styles.sheetHeader}>
              <h2 className={styles.sheetTitle}>공유 범위</h2>
              <button type="button" className={styles.sheetCloseBtn} onClick={closeSheet} aria-label="닫기">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className={styles.moreSheetBody}>
              {scopeLoading && !scope ? (
                <div className={styles.scopeEmpty}>공유 범위 불러오는 중...</div>
              ) : scope && !scope.linked ? (
                <div className={styles.scopeEmpty}>가족 앱에 같은 사진이 없어요</div>
              ) : scope ? (
                <div className={styles.scopeList}>
                  <button
                    type="button"
                    className={`${styles.scopeRow} ${scope.shared ? styles.scopeRowOn : ''}`}
                    onClick={() => toggleScope('shared')}
                    disabled={scopeBusy !== null}
                    aria-pressed={scope.shared}
                  >
                    <span className={styles.scopeIcon}><Icon name="home" size={19} /></span>
                    <span className={styles.scopeText}>
                      <strong>땅땅&콩콩</strong>
                      <span>우리 가족</span>
                    </span>
                    <span className={`${styles.scopeSwitch} ${scope.shared ? styles.scopeSwitchOn : ''}`}>
                      <span className={styles.scopeSwitchKnob} />
                    </span>
                  </button>

                  <button
                    type="button"
                    className={`${styles.scopeRow} ${scope.externalShared ? styles.scopeRowOn : ''}`}
                    onClick={() => toggleScope('externalShared')}
                    disabled={scopeBusy !== null || !scope.shared}
                    aria-pressed={scope.externalShared}
                  >
                    <span className={styles.scopeIcon}>
                      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="12" cy="12" r="9" />
                        <path d="M3.2 9.2h17.6M3.2 14.8h17.6" />
                        <path d="M12 3c-2.4 2.5-3.6 5.5-3.6 9s1.2 6.5 3.6 9c2.4-2.5 3.6-5.5 3.6-9S14.4 5.5 12 3z" />
                      </svg>
                    </span>
                    <span className={styles.scopeText}>
                      <strong>Peanut World</strong>
                      <span>{scope.shared ? '승인받은 지인까지' : '땅땅&콩콩을 먼저 켜세요'}</span>
                    </span>
                    <span className={`${styles.scopeSwitch} ${scope.externalShared ? styles.scopeSwitchOn : ''}`}>
                      <span className={styles.scopeSwitchKnob} />
                    </span>
                  </button>
                </div>
              ) : null}

              {scopeErr && <div className={styles.scopeErr}>{scopeErr}</div>}
            </div>
          </section>
        </div>
      )}

      {canNote && activeSheet === 'note' && activeItem && (
        <NoteSheet
          open
          kind="media"
          mediaId={activeItem.id}
          initialNote={noteMap[activeItem.id]}
          subtitle={dateTimeText || undefined}
          audienceHint="땅콩땅콩에서 이 사진을 보는 사람에게도 보여요"
          manageBackClose={false}
          onClose={closeSheet}
          onSaved={(saved) => {
            setNoteMap(prev => ({ ...prev, [activeItem.id]: saved }));
            onNoteChange?.(activeItem.id, !!saved.text);
          }}
        />
      )}
    </div>
  );
}
