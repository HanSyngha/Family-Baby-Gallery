import { useNavigate } from 'react-router-dom';
import { takeGalleryReturn } from '../lib/galleryReturn';
import { useState, useCallback, useEffect, useLayoutEffect, useRef, useMemo, lazy, Suspense } from 'react';
import { api, type User, type MediaItem, type GalleryEvent, type XmasState } from '../api';
import { getViewerHighResWidth, loadHls } from '../lib/viewerPreload';
import { useUploadQueue } from '../hooks/useUploadQueue';
import { useProcessingStatus } from '../hooks/useProcessingStatus';
import { uploadFailReason } from '../lib/uploadFailReason';
import { usePinchColumns } from '../hooks/usePinchColumns';
import { usePushNotification } from '../hooks/usePushNotification';
import { useBackClose } from '../hooks/useBackClose';
import MediaGrid from '../components/MediaGrid';
const MediaViewer = lazy(() => import('../components/MediaViewer'));
const UploadModal = lazy(() => import('../components/UploadModal'));
const Admin = lazy(() => import('./Admin'));
const XmasTreeModal = lazy(() => import('../components/XmasTreeModal'));
import DateScrubber from '../components/DateScrubber';
import styles from './Gallery.module.css';
import Icon from '../components/ui/Icon';
import { showToast } from '../components/ui/Toast';

interface Props {
  user: User;
  onLogout: () => void;
}

type SortMode = 'recent' | 'likes' | 'views' | 'favorites';

// 업로드 복원(#3): viewer(부모님·친척)가 구앱에 올리면 땅콩패밀리 땅땅&콩콩으로 동기화됨.
// 기본 활성. env VITE_UPLOAD_ENABLED='false'로만 비활성(kill-switch).
const UPLOAD_ENABLED = import.meta.env.VITE_UPLOAD_ENABLED !== 'false';

// 설이 생일 계산
const BIRTH = new Date(2026, 1, 19);
BIRTH.setHours(0, 0, 0, 0);
const MILESTONES = [50, 100, 200, 300, 365, 500, 730, 1000];

function getDaysSinceBirth() {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.floor((today.getTime() - BIRTH.getTime()) / 86400000) + 1;
}

function sameMediaOrder(a: { id: number; createdAt: string; hasNote?: boolean }[], b: { id: number; createdAt: string; hasNote?: boolean }[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].createdAt !== b[i].createdAt || !!a[i].hasNote !== !!b[i].hasNote) return false;
  }
  return true;
}

export default function Gallery({ user, onLogout }: Props) {
  const navigate = useNavigate();
  const [items, setItems] = useState<MediaItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [prevCursor, setPrevCursor] = useState<string | null>(null); // 날짜 점프 후 위(더 최근)로 이어 불러올 커서
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [showUpload, setShowUpload] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const [showAdmin, setShowAdmin] = useState(false);
  const [xmasData, setXmasData] = useState<XmasState | null>(null);
  const [showXmas, setShowXmas] = useState(false);
  const [sort, setSort] = useState<SortMode>('recent');
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [sharing, setSharing] = useState(false);
  const [shuffledItems, setShuffledItems] = useState<MediaItem[] | null>(null);
  const [randomSession, setRandomSession] = useState<{ seed: string; nextCursor: string | null } | null>(null);
  const randomSessionRef = useRef<{ seed: string; nextCursor: string | null } | null>(null);
  randomSessionRef.current = randomSession;
  const loadingMoreRandomRef = useRef(false);
  const prefetchedRandomRef = useRef<{ seed: string; items: MediaItem[]; nextCursor: string | null; version: string | null } | null>(null);
  const prefetchingRandomRef = useRef(false);
  const initialLoad = useRef(false);
  const nextCursorRef = useRef<string | null>(null);
  const [allDays, setAllDays] = useState<string[]>([]);
  const allDaysRef = useRef(allDays);
  allDaysRef.current = allDays;
  const mediaVersionRef = useRef<string | null>(null);
  const [jumping, setJumping] = useState(false);

  const daysSinceBirth = getDaysSinceBirth();
  const isMilestone = MILESTONES.includes(daysSinceBirth);
  const isBirthday = (() => {
    const today = new Date();
    return today.getMonth() === BIRTH.getMonth() && today.getDate() === BIRTH.getDate();
  })();

  // 목록을 통째로 바꿀 때(처음부터·날짜 점프)마다 +1. 그 전에 나간 요청의 응답은 버린다
  // (점프 직전에 진행 중이던 '더 불러오기'가 새 목록 뒤에 붙고 커서를 옛 위치로 되돌리던 문제)
  const listGenRef = useRef(0);
  // 현재 로드된 창의 시작 커서(맨 위면 null, 날짜 점프 후엔 그 지점). 메타 수정/복귀 리프레시 때 같은 구간을 유지한다.
  const windowAnchorRef = useRef<string | null>(null);
  const lastSyncAtRef = useRef(0);
  const lightboxIndexRef = useRef<number | null>(null);
  lightboxIndexRef.current = lightboxIndex;
  const shuffledItemsRef = useRef(shuffledItems);
  shuffledItemsRef.current = shuffledItems;
  const prevCursorRef = useRef<string | null>(null);
  prevCursorRef.current = prevCursor;

  const loadMore = useCallback(async (cursor?: string | null, sortMode?: SortMode, opts?: { silent?: boolean }) => {
    const s = sortMode ?? sort;
    const gen = cursor ? listGenRef.current : ++listGenRef.current;
    if (cursor) {
      setLoadMoreError(false);
    } else if (!opts?.silent) {
      setLoadError(false);
      setLoadMoreError(false);
    }
    try {
      const data = await api.getMedia(cursor, s);
      if (gen !== listGenRef.current) return null;
      if (cursor) {
        setItems(prev => [...prev, ...data.items]);
      } else {
        setItems(data.items);
        setPrevCursor(null);
        windowAnchorRef.current = null;
        setLoadError(false);
      }
      setLoadMoreError(false);
      setNextCursor(data.nextCursor);
      nextCursorRef.current = data.nextCursor;
      lastSyncAtRef.current = Date.now();
      return data.nextCursor;
    } catch {
      if (gen !== listGenRef.current) return null;
      if (cursor) {
        setLoadMoreError(true);
      } else if (!opts?.silent) {
        setLoadError(true);
      } else {
        showToast('목록을 새로고침하지 못했어요');
      }
      return null;
    }
  }, [sort]);

  const fetchMediaDates = useCallback(() => {
    return api.getMediaDates().then(d => {
      mediaVersionRef.current = d.version;
      setAllDays(prev => (prev.length === d.days.length && prev.every((x, i) => x === d.days[i]) ? prev : d.days));
    }).catch(() => {});
  }, []);

  // 전체 미디어 날짜(달·일) — 날짜 이동 달력이 '아직 안 불러온 과거 달'도 보여주도록 (고유 날짜만 가볍게 조회)
  useEffect(() => {
    let alive = true;
    api.getMediaDates().then(d => {
      if (!alive) return;
      mediaVersionRef.current = d.version;
      setAllDays(d.days);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  // 크리스마스 '설이 트리 꾸미기' (한시 기능): 기간 중이면 세션당 1회 자동 팝업
  useEffect(() => {
    let alive = true;
    api.getXmas().then(d => {
      if (!alive) return;
      setXmasData(d);
      if (d.autoPopup) {
        try {
          if (!sessionStorage.getItem('xmas_tree_seen_2026')) {
            sessionStorage.setItem('xmas_tree_seen_2026', '1');
            setShowXmas(true);
          }
        } catch {
          setShowXmas(true);
        }
      }
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const openXmas = useCallback(() => {
    setShowXmas(true);
    api.getXmas().then(d => setXmasData(d)).catch(() => {});
  }, []);

  const allMonths = useMemo(() => {
    const set = new Set<string>();
    for (const d of allDays) { const ym = d.slice(0, 7); if (ym) set.add(ym); }
    return Array.from(set).sort((a, b) => b.localeCompare(a));
  }, [allDays]);

  // 특정 날짜로 '바로' 점프: 서버 커서를 그 날짜로 세팅 → 요청 1번으로 그 지점부터 로드.
  // (예전 방식은 지금~그 날짜까지 페이지를 전부 순차 로드해서 옛날일수록 끝없이 걸렸음)
  // 위쪽은 첫 항목을 prevCursor로 두고, 맨 위 근처에 오면 그보다 최근 것을 앞에 붙인다.
  const jumpToDate = useCallback(async (cursor: string) => {
    setJumping(true);
    const gen = ++listGenRef.current;
    try {
      const data = await api.getMedia(cursor, 'recent');
      if (gen !== listGenRef.current) return;
      windowAnchorRef.current = cursor;
      setItems(data.items);
      setNextCursor(data.nextCursor);
      nextCursorRef.current = data.nextCursor;
      setPrevCursor(data.items.length ? `${data.items[0].createdAt}|${data.items[0].id}` : null);
      setLoadError(false);
      setLoadMoreError(false);
      lastSyncAtRef.current = Date.now();
      requestAnimationFrame(() => { const el = getScrollEl(); if (el) el.scrollTop = 0; });
    } catch {
      showToast('날짜로 이동하지 못했어요');
    } finally {
      setJumping(false);
    }
    // getScrollEl은 stable이라 deps 생략
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 월: 그 달 끝(YYYY-MM-99)부터 / 일: 그 날 끝(YYYY-MM-DD 99)부터 — createdAt < cursor 문자열 비교
  const jumpToMonth = useCallback((month: string) => jumpToDate(`${month}-99`), [jumpToDate]);
  const jumpToDay = useCallback((day: string) => jumpToDate(`${day} 99`), [jumpToDate]);

  const [pollingActive, setPollingActive] = useState(false);
  const processing = useProcessingStatus(pollingActive);

  const handleUploaded = useCallback(() => {
    prefetchedRandomRef.current = null;
    setPollingActive(true);
    setTimeout(() => { loadMore(null, sort, { silent: true }); fetchMediaDates(); }, 1500);
  }, [loadMore, sort, fetchMediaDates]);

  const uploadQueue = useUploadQueue(handleUploaded);
  const { columns, bind: bindPinch } = usePinchColumns();
  const { pushState, togglePush } = usePushNotification(true);
  const gridRef = useRef<HTMLElement>(null);
  const [installPrompt, setInstallPrompt] = useState<any>(null);
  const [events, setEvents] = useState<GalleryEvent[]>([]);
  const refetchEvents = useCallback(() => { api.getGalleryEvents().then(setEvents).catch(() => {}); }, []);
  useEffect(() => { refetchEvents(); }, [refetchEvents]);
  // 빠른 날짜 이동: 그리드의 가장 가까운 스크롤 부모
  const getScrollEl = useCallback((): HTMLElement | null => {
    let el = gridRef.current as HTMLElement | null;
    while (el) {
      const oy = getComputedStyle(el).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight) return el;
      el = el.parentElement;
    }
    return document.scrollingElement as HTMLElement | null;
  }, []);

  useEffect(() => {
    // 이미 설치된 경우 표시 안 함
    if (window.matchMedia('(display-mode: standalone)').matches) return;
    const handler = (e: Event) => { e.preventDefault(); setInstallPrompt(e); };
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);

  useEffect(() => {
    if (initialLoad.current) return;
    initialLoad.current = true;
    // 하루 이야기에서 돌아온 것이면 보던 날짜부터 연다
    const back = takeGalleryReturn();
    (back ? jumpToDay(back) : loadMore()).finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadMore]);

  useEffect(() => {
    return bindPinch(gridRef.current);
  }, [bindPinch]);

  useEffect(() => {
    if (processing.justFinished) {
      prefetchedRandomRef.current = null;
      loadMore(null, sort, { silent: true });
      fetchMediaDates();
      setPollingActive(false);
    }
  }, [processing.justFinished, loadMore, sort, fetchMediaDates]);

  // 갤러리가 한가할 때 뷰어 청크·hls.js(영상 있을 때)·무작위 첫 묶음(첫 장 1장만 이미지 프리로드) 준비
  useEffect(() => {
    if (loading || items.length === 0) return;
    let cancelled = false;
    const hasVideo = items.some(i => i.type === 'video');
    const runIdle = () => {
      if (cancelled) return;
      void import('../components/MediaViewer');
      if (hasVideo) void loadHls();
      if (!prefetchedRandomRef.current && !prefetchingRandomRef.current && lightboxIndexRef.current === null) {
        prefetchingRandomRef.current = true;
        const verAtStart = mediaVersionRef.current;
        api.getMediaRandom({ limit: 30 })
          .then(res => {
            if (cancelled || res.items.length === 0) return;
            if (verAtStart !== null && mediaVersionRef.current !== null && mediaVersionRef.current !== verAtStart) return;
            prefetchedRandomRef.current = {
              seed: res.seed,
              items: res.items,
              nextCursor: res.nextCursor,
              version: mediaVersionRef.current,
            };
            const first = res.items[0];
            const img = new Image();
            img.src = first.type === 'video'
              ? api.thumbUrl(first.id, first.filename, 640)
              : api.thumbUrl(first.id, first.filename, getViewerHighResWidth());
          })
          .catch(() => {})
          .finally(() => { prefetchingRandomRef.current = false; });
      }
    };
    let timer: number | undefined;
    let idleId: number | undefined;
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
    const cic = (window as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
    const schedule = (delayMs: number) => {
      timer = window.setTimeout(() => {
        if (cancelled) return;
        if (ric) idleId = ric(runIdle, { timeout: 2500 });
        else runIdle();
      }, delayMs);
    };
    const onLoad = () => schedule(800);
    if (document.readyState === 'complete') {
      schedule(1200);
    } else {
      window.addEventListener('load', onLoad, { once: true });
    }
    return () => {
      cancelled = true;
      window.removeEventListener('load', onLoad);
      if (timer !== undefined) window.clearTimeout(timer);
      if (idleId !== undefined) cic?.(idleId);
    };
  }, [loading, items.length > 0]);

  const handleRetryLoad = useCallback(() => {
    setLoading(true);
    setLoadError(false);
    if (allDaysRef.current.length === 0) {
      fetchMediaDates();
    }
    if (events.length === 0) {
      refetchEvents();
    }
    loadMore(null, sort).finally(() => setLoading(false));
  }, [loadMore, sort, events.length, fetchMediaDates, refetchEvents]);

  const handleSortChange = useCallback((newSort: SortMode) => {
    if (newSort === sort && !loadError) return;
    setSort(newSort);
    setLoading(true);
    loadMore(null, newSort).finally(() => setLoading(false));
  }, [sort, loadError, loadMore]);

  const loadingMoreRef = useRef(false);
  const handleLoadMore = useCallback(() => {
    if (!nextCursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    loadMore(nextCursor).finally(() => { loadingMoreRef.current = false; });
  }, [nextCursor, loadMore]);

  // 위로 끼워 넣을 때 화면이 튀지 않게: 붙이기 직전 스크롤 위치·높이를 기억했다가
  // 렌더 직후(페인트 전) 늘어난 높이만큼 내려 준다.
  const prependAnchorRef = useRef<{ el: HTMLElement; top: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const a = prependAnchorRef.current;
    if (!a) return;
    prependAnchorRef.current = null;
    // html { scroll-behavior: smooth }면 보정까지 애니메이션돼 화면이 내려갔다 미끄러져 온다 → 이 순간만 즉시 이동
    const prev = a.el.style.scrollBehavior;
    a.el.style.scrollBehavior = 'auto';
    a.el.scrollTop = a.top + (a.el.scrollHeight - a.height);
    a.el.style.scrollBehavior = prev;
  }, [items]);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const loadingNewerRef = useRef(false);
  const handleLoadNewer = useCallback(() => {
    if (!prevCursor || loadingNewerRef.current) return;
    loadingNewerRef.current = true;
    const gen = listGenRef.current;
    api.getMediaNewer(prevCursor).then(data => {
      if (gen !== listGenRef.current) return;
      const el = getScrollEl();
      if (el) prependAnchorRef.current = { el, top: el.scrollTop, height: el.scrollHeight };
      const have = new Set(itemsRef.current.map(i => i.id));
      const fresh = data.items.filter(i => !have.has(i.id));
      setItems(prev => [...fresh, ...prev]);
      setPrevCursor(data.prevCursor);
      if (!data.prevCursor) {
        windowAnchorRef.current = null;
      } else if (fresh.length > 0) {
        windowAnchorRef.current = `${fresh[0].createdAt}|${fresh[0].id + 1}`;
      }
      // 라이트박스가 열려 있으면 보던 사진이 바뀌지 않게 번호를 민다(셔플 재생은 별도 목록이라 제외)
      if (!shuffledItems && fresh.length) setLightboxIndex(i => (i === null ? i : i + fresh.length));
    }).catch(() => {
      showToast('이전 사진을 불러오지 못했어요');
    }).finally(() => { loadingNewerRef.current = false; });
    // getScrollEl은 stable이라 deps 생략
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prevCursor, shuffledItems]);

  // 목록·뷰어에서 한 장을 뺀다(지웠을 때, 다른 기기에서 이미 지워진 걸 알았을 때).
  const removeLocal = useCallback((id: number) => {
    prefetchedRandomRef.current = null;
    const activeList = shuffledItemsRef.current ?? itemsRef.current;
    const nextLen = activeList.filter(i => i.id !== id).length;
    setItems(prev => prev.filter(i => i.id !== id));
    fetchMediaDates();
    if (shuffledItemsRef.current) {
      setShuffledItems(prev => {
        if (!prev) return null;
        const filtered = prev.filter(i => i.id !== id);
        return filtered.length > 0 ? filtered : null;
      });
    }
    if (nextLen === 0) {
      setLightboxIndex(null);
      setShuffledItems(null);
    } else {
      setLightboxIndex(prev => (prev === null ? null : Math.min(prev, nextLen - 1)));
    }
  }, [fetchMediaDates]);

  const handleDelete = useCallback(async (id: number) => {
    await api.deleteMedia(id);
    removeLocal(id);
  }, [removeLocal]);

  const handleGone = useCallback((id: number) => {
    removeLocal(id);
    showToast('지워진 사진이라 목록에서 뺐어요');
  }, [removeLocal]);

  const handleLikeToggle = useCallback((id: number, liked: boolean) => {
    const patch = (list: MediaItem[]) =>
      list.map(item =>
        item.id === id && item.liked !== liked
          ? { ...item, liked, likeCount: Math.max(0, item.likeCount + (liked ? 1 : -1)) }
          : item
      );
    setItems(patch);
    setShuffledItems(prev => (prev ? (patch(prev as unknown as MediaItem[]) as unknown as typeof prev) : prev));
  }, []);

  const handleFavoriteToggle = useCallback((id: number, favorited: boolean) => {
    const patch = (list: MediaItem[]) =>
      list.map(item =>
        item.id === id ? { ...item, favorited } : item
      );
    setItems(patch);
    setShuffledItems(prev => (prev ? (patch(prev as unknown as MediaItem[]) as unknown as typeof prev) : prev));
  }, []);

  const handleCommentCountChange = useCallback((id: number, count: number) => {
    const patch = (list: MediaItem[]) =>
      list.map(item => (item.id === id ? { ...item, commentCount: count } : item));
    setItems(patch);
    setShuffledItems(prev => (prev ? (patch(prev as unknown as MediaItem[]) as unknown as typeof prev) : prev));
  }, []);

  const handleNoteChange = useCallback((id: number, hasNote: boolean) => {
    const patch = (list: MediaItem[]) =>
      list.map(item => (item.id === id ? { ...item, hasNote: hasNote || undefined } : item));
    setItems(patch);
    setShuffledItems(prev => (prev ? (patch(prev as unknown as MediaItem[]) as unknown as typeof prev) : prev));
  }, []);

  // 서버 기준으로 현재 구간을 다시 불러와 날짜 그룹·사진 순서·스크러버를 즉시 맞춘다.
  const refreshList = useCallback(async (opts?: { edited?: { id: number; createdAt: string }; onlyIfChanged?: boolean }) => {
    const gen = ++listGenRef.current;

    try {
      if (opts?.onlyIfChanged && sort === 'recent' && itemsRef.current.length > 0 && mediaVersionRef.current !== null) {
        const vData = await api.getMediaVersion();
        if (gen !== listGenRef.current) return;
        lastSyncAtRef.current = Date.now();
        if (vData.version === mediaVersionRef.current) {
          return;
        }
        mediaVersionRef.current = vData.version;
      }

      const datesPromise = fetchMediaDates();
      let freshItems: MediaItem[] = [];
      let freshNext: string | null = null;
      let freshPrev: string | null = null;

      if (sort !== 'recent') {
        const data = await api.getMedia(null, sort);
        if (gen !== listGenRef.current) return;
        freshItems = data.items;
        freshNext = data.nextCursor;
        freshPrev = null;
      } else {
        let startCursor: string | null = prevCursorRef.current ? windowAnchorRef.current : null;
        if (startCursor && opts?.edited && startCursor.endsWith(`|${opts.edited.id + 1}`)) {
          const other = itemsRef.current.find(i => i.id !== opts.edited!.id);
          startCursor = other ? `${other.createdAt}|${other.id + 1}` : null;
        }
        const targetCount = Math.max(20, Math.min(itemsRef.current.length, 200));
        let cur: string | null = startCursor;
        const collected: MediaItem[] = [];
        const seen = new Set<number>();

        while (collected.length < targetCount) {
          const pageLimit = Math.min(50, Math.max(20, targetCount - collected.length));
          const data = await api.getMedia(cur, 'recent', pageLimit);
          if (gen !== listGenRef.current) return;
          for (const it of data.items) {
            if (!seen.has(it.id)) { seen.add(it.id); collected.push(it); }
          }
          freshNext = data.nextCursor;
          if (!freshNext || data.items.length === 0) break;
          cur = freshNext;
        }

        // 점프한 날짜의 사진이 모두 다른 날로 옮겨져 비면 맨 위로 복귀
        if (collected.length === 0 && startCursor !== null) {
          const top = await api.getMedia(null, 'recent', 20);
          if (gen !== listGenRef.current) return;
          collected.push(...top.items);
          freshNext = top.nextCursor;
          startCursor = null;
          windowAnchorRef.current = null;
        }

        freshItems = collected;
        freshPrev = startCursor === null ? null : (collected.length ? `${collected[0].createdAt}|${collected[0].id}` : null);
        if (startCursor !== null && collected.length > 0) {
          windowAnchorRef.current = `${collected[0].createdAt}|${collected[0].id + 1}`;
        }
      }

      lastSyncAtRef.current = Date.now();
      if (opts?.onlyIfChanged && sameMediaOrder(itemsRef.current, freshItems)) {
        await datesPromise;
        return;
      }

      prefetchedRandomRef.current = null;
      setItems(freshItems);
      setNextCursor(freshNext);
      nextCursorRef.current = freshNext;
      setPrevCursor(freshPrev);

      if (opts?.edited) {
        const { id, createdAt } = opts.edited;
        setShuffledItems(prev => prev ? prev.map(i => i.id === id ? { ...i, createdAt } as any : i) : prev);
        if (!shuffledItemsRef.current && lightboxIndexRef.current !== null) {
          const newIdx = freshItems.findIndex(i => i.id === id);
          if (newIdx >= 0) {
            setLightboxIndex(newIdx);
          } else {
            // 현재 창 밖의 날짜로 이동한 경우 라이트박스를 닫아 잘못된 사진/날짜 고정을 방지
            setLightboxIndex(null);
          }
        }
      }
      await datesPromise;
    } catch { /* 네트워크 일시 오류는 무시 */ }
  }, [sort, fetchMediaDates]);

  const handleDateChange = useCallback(async (id: number, createdAt: string) => {
    await refreshList({ edited: { id, createdAt } });
  }, [refreshList]);

  // 다른 앱(땅콩패밀리 등)에서 메타데이터를 고치고 돌아왔을 때 변경분이 있으면 자동 반영
  useEffect(() => {
    const checkFresh = () => {
      if (document.visibilityState !== 'visible') return;
      if (lightboxIndexRef.current !== null || selectMode || showUpload || showAdmin || jumping) return;
      if (itemsRef.current.length > 100) return;
      if (Date.now() - lastSyncAtRef.current < 3000) return;
      refreshList({ onlyIfChanged: true });
    };
    document.addEventListener('visibilitychange', checkFresh);
    return () => document.removeEventListener('visibilitychange', checkFresh);
  }, [selectMode, showUpload, showAdmin, jumping, refreshList]);

  // 선택 모드
  const enterSelectMode = useCallback((firstId?: number) => {
    setSelectMode(true);
    if (firstId) setSelectedIds(new Set([firstId]));
  }, []);

  const exitSelectMode = useCallback(() => {
    setSelectMode(false);
    setSelectedIds(new Set());
  }, []);

  const toggleSelect = useCallback((id: number) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleItemClick = useCallback((index: number) => {
    if (selectMode) {
      toggleSelect(items[index].id);
    } else {
      openLightbox(index);
    }
  }, [selectMode, items]);

  // 공유
  const canShare = typeof navigator !== 'undefined' && 'share' in navigator;

  const handleShare = useCallback(async () => {
    if (selectedIds.size === 0) return;
    setSharing(true);
    try {
      const files = await Promise.all(
        Array.from(selectedIds).map(async (id) => {
          const item = items.find(i => i.id === id)!;
          const res = await fetch(api.fileUrl(id, item.filename), { credentials: 'include' });
          if (!res.ok) throw new Error('fetch failed');
          const blob = await res.blob();
          return new File([blob], item.originalName, { type: item.mimeType });
        })
      );
      await navigator.share({ files } as any);
      // 공유 성공 시 기록
      Array.from(selectedIds).forEach(id => api.recordShare(id).catch(() => {}));
    } catch (e: any) {
      if (e?.name !== 'AbortError') showToast('공유하지 못했어요');
    } finally {
      setSharing(false);
    }
  }, [selectedIds, items]);

  // 월별 타임라인
  const months = useMemo(() => {
    if (sort !== 'recent') return [];
    const seen = new Set<string>();
    return items.reduce<string[]>((acc, item) => {
      const m = item.createdAt.slice(0, 7);
      if (!seen.has(m)) { seen.add(m); acc.push(m); }
      return acc;
    }, []);
  }, [items, sort]);

  const scrollToMonth = useCallback((month: string) => {
    document.getElementById(`month-${month}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  // 뒤로가기로 라이트박스/모달 닫기
  const openLightbox = useCallback((index: number) => {
    setLightboxIndex(index);
  }, []);

  const closeLightbox = useCallback(() => {
    setLightboxIndex(null);
    setShuffledItems(null);
    setRandomSession(null);
    loadingMoreRandomRef.current = false;
  }, []);

  const startRandomSlideshow = useCallback(async () => {
    const cached = prefetchedRandomRef.current;
    if (cached && cached.items.length > 0 && cached.version === mediaVersionRef.current) {
      prefetchedRandomRef.current = null;
      setShuffledItems(cached.items);
      setRandomSession({ seed: cached.seed, nextCursor: cached.nextCursor });
      setLightboxIndex(0);
      return;
    }
    prefetchedRandomRef.current = null;
    try {
      const res = await api.getMediaRandom({ limit: 30 });
      if (res.items.length === 0) return;
      setShuffledItems(res.items);
      setRandomSession({ seed: res.seed, nextCursor: res.nextCursor });
      setLightboxIndex(0);
    } catch {
      showToast('랜덤 재생을 시작하지 못했어요');
    }
  }, []);

  const handleLoadMoreRandom = useCallback(() => {
    const sess = randomSessionRef.current;
    if (!sess || !sess.nextCursor || loadingMoreRandomRef.current) return;
    loadingMoreRandomRef.current = true;
    const { seed, nextCursor: cur } = sess;
    api.getMediaRandom({ seed, cursor: cur, limit: 30 })
      .then(res => {
        if (randomSessionRef.current?.seed !== seed) return;
        setShuffledItems(prev => {
          if (!prev) return prev;
          const have = new Set(prev.map(i => i.id));
          const fresh = res.items.filter(i => !have.has(i.id));
          return fresh.length ? [...prev, ...fresh] : prev;
        });
        setRandomSession(prev => (prev && prev.seed === seed ? { seed, nextCursor: res.nextCursor } : prev));
      })
      .catch(() => {})
      .finally(() => { loadingMoreRandomRef.current = false; });
  }, []);

  // 선택한 항목만 무한 반복 재생
  const playSelected = useCallback(() => {
    const sel = items.filter(i => selectedIds.has(i.id));
    if (sel.length === 0) return;
    setRandomSession(null);
    setShuffledItems(sel);
    setLightboxIndex(0);
    exitSelectMode();
  }, [items, selectedIds, exitSelectMode]);

  // 선택한 항목 일괄 다운로드 (순차)
  const downloadSelected = useCallback(() => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    ids.forEach((id, i) => {
      setTimeout(() => {
        const a = document.createElement('a');
        a.href = api.downloadUrl(id);
        a.setAttribute('download', '');
        document.body.appendChild(a);
        a.click();
        a.remove();
      }, i * 500);
    });
  }, [selectedIds]);

  const openUpload = useCallback(() => {
    setShowUpload(true);
  }, []);

  const closeUpload = useCallback(() => {
    setShowUpload(false);
  }, []);

  const closeAdmin = useCallback(() => setShowAdmin(false), []);
  const closeMenu = useCallback(() => setShowMenu(false), []);

  const lightboxOpen = lightboxIndex !== null && !!((shuffledItems as any) ?? items)[lightboxIndex];
  useBackClose(lightboxOpen, closeLightbox, 'viewer');
  useBackClose(showUpload, closeUpload, 'upload');
  useBackClose(showAdmin, closeAdmin, 'admin');
  useBackClose(showMenu, closeMenu, 'menu');

  // 패밀리앱에서 들어온 master에게만 '땅콩패밀리로' 돌아가기 제공 (non-master는 패밀리앱 접근 경로 없음)
  const fromFamily = (() => { try { return sessionStorage.getItem('peanut_from_family') === '1'; } catch { return false; } })();

  return (
    <div className={styles.layout}>
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          {fromFamily && user.role === 'master' && (
            <button
              onClick={() => { window.location.href = 'https://syngha.synology.me:2290'; }}
              aria-label="땅콩패밀리로 돌아가기"
              style={{ background: 'none', border: 'none', padding: '4px 6px 4px 0', display: 'flex', alignItems: 'center', color: 'var(--color-text)', cursor: 'pointer' }}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
            </button>
          )}
          <img src="/땅땅로고.png" alt="" className={styles.headerLogo} />
          <div className={styles.headerTitleWrap}>
            <span className={styles.headerTitle}><span>땅콩땅콩</span><span>땅콩콩땅</span></span>
          </div>
        </div>
        <div className={styles.headerRight}>
          {!selectMode && xmasData?.active && (
            <button
              className={styles.selectBtn}
              onClick={openXmas}
              title="설이 트리 꾸미기"
              aria-label="설이 트리 꾸미기"
              style={{ color: '#1f7a4c', borderColor: 'rgba(31,122,76,0.35)' }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <polygon points="12,2 13.4,5 16.6,5.3 14.1,7.3 14.9,10.4 12,8.7 9.1,10.4 9.9,7.3 7.4,5.3 10.6,5" fill="#eab308" />
                <path d="M12 7 L6.5 14 H10 L5 20 H19 L14 14 H17.5 Z" fill="#1f7a4c" />
                <rect x="10.8" y="20" width="2.4" height="2.6" rx="0.6" fill="#7c4a2d" />
              </svg>
            </button>
          )}
          {!selectMode && (
            <button
              className={styles.selectBtn}
              onClick={() => navigate('/game')}
              title="설이 키우기"
              aria-label="설이 키우기"
            >
              <Icon name="baby" size={16} />
            </button>
          )}
          {!selectMode && (
            <button className={styles.selectBtn} onClick={() => navigate('/timeline')} title="타임라인" aria-label="타임라인 — 지나온 날 훑어보기">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
            </button>
          )}
          {!selectMode && items.length > 0 && (
            <button className={styles.selectBtn} onClick={startRandomSlideshow} title="랜덤 재생">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <polygon points="5 3 19 12 5 21 5 3" />
              </svg>
            </button>
          )}
          {canShare && !selectMode && (
            <button className={styles.selectBtn} onClick={() => enterSelectMode()}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <rect x="3" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" />
                <path d="M17.5 14v7M14 17.5h7" />
              </svg>
            </button>
          )}
          {selectMode && (
            <button className={styles.selectCancelBtn} onClick={exitSelectMode}>취소</button>
          )}
          {UPLOAD_ENABLED && (
            <button className={styles.uploadBtn} onClick={() => openUpload()}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                <path d="M12 5v14M5 12h14" />
              </svg>
              올리기
            </button>
          )}
          <div className={styles.menuWrap}>
            <button className={styles.avatar} onClick={() => setShowMenu(!showMenu)}>
              {user.profileImage
                ? <img src={user.profileImage} alt="" />
                : <span>{user.name[0]}</span>
              }
            </button>
            {showMenu && (
              <div className={styles.menu}>
                <div className={styles.menuName}>{user.name}</div>
                {pushState !== 'unsupported' && (
                  <button onClick={(e) => { e.stopPropagation(); togglePush(); }} className={styles.menuItem}>
                    <span>알림</span>
                    <span className={`${styles.toggle} ${pushState === 'on' ? styles.toggleOn : ''}`}>
                      <span className={styles.toggleKnob} />
                    </span>
                  </button>
                )}
                {pushState === 'denied' && (
                  <div className={styles.menuHint}>브라우저 설정에서 알림을 허용해주세요</div>
                )}
                {user.role === 'master' && (
                  <button onClick={() => { setShowMenu(false); setShowAdmin(true); }}>사용자 관리</button>
                )}
                <button onClick={() => { setShowMenu(false); onLogout(); }}>로그아웃</button>
              </div>
            )}
          </div>
        </div>
      </header>

      <main className={styles.main} ref={gridRef as React.RefObject<HTMLElement>}>
        {/* 앱 설치 배너 */}
        {installPrompt && (
          <div className={styles.pushBanner}>
            <span>땅콩땅콩 앱을 다운로드 해보세요</span>
            <button className={styles.pushBannerBtn} onClick={() => { installPrompt.prompt(); installPrompt.userChoice.then(() => setInstallPrompt(null)); }}>설치하기</button>
          </div>
        )}
        {/* 알림 배너 */}
        {pushState === 'off' && (
          <div className={styles.pushBanner}>
            <span>새 사진/영상이 올라오면 알림을 받아보세요</span>
            <button onClick={togglePush} className={styles.pushBannerBtn}>알림 켜기</button>
          </div>
        )}

        {/* 설이 배너 */}
        <div className={`${styles.babyBanner} ${isBirthday || isMilestone ? styles.babyMilestone : ''}`}>
          {isBirthday
            ? <>🎂 오늘은 설이 생일이에요! <strong>{daysSinceBirth === 1 ? '첫째 날' : `${Math.floor((daysSinceBirth - 1) / 365) + 1}번째 생일`}</strong> 🎉</>
            : isMilestone
              ? <>설이가 태어난지 <strong>{daysSinceBirth}일</strong> 되는 특별한 날이에요! 🎉</>
              : <>오늘은 설이가 태어난지 <strong>{daysSinceBirth}일</strong>째 되는 날이에요!</>
          }
        </div>

        {!loading && (items.length > 0 || sort !== 'recent') && (
          <div className={styles.sortBar} role="tablist" aria-label="정렬">
            <button
              role="tab"
              aria-selected={sort === 'recent'}
              className={`${styles.sortBtn} ${sort === 'recent' ? styles.sortActive : ''}`}
              onClick={() => handleSortChange('recent')}
            >
              <svg className={styles.sortIcon} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" />
              </svg>
              <span>최신순</span>
            </button>
            <button
              role="tab"
              aria-selected={sort === 'likes'}
              className={`${styles.sortBtn} ${sort === 'likes' ? styles.sortActive : ''}`}
              onClick={() => handleSortChange('likes')}
            >
              <svg className={styles.sortIcon} width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true">
                <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
              </svg>
              <span>좋아요순</span>
            </button>
            <button
              role="tab"
              aria-selected={sort === 'views'}
              className={`${styles.sortBtn} ${sort === 'views' ? styles.sortActive : ''}`}
              onClick={() => handleSortChange('views')}
            >
              <svg className={styles.sortIcon} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
              <span>조회순</span>
            </button>
            <button
              role="tab"
              aria-selected={sort === 'favorites'}
              className={`${styles.sortBtn} ${sort === 'favorites' ? styles.sortActive : ''}`}
              onClick={() => handleSortChange('favorites')}
            >
              <svg className={styles.sortIcon} width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true">
                <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
              </svg>
              <span>즐겨찾기</span>
            </button>
          </div>
        )}

        {/* 월별 타임라인 점프 */}
        {months.length > 1 && (
          <div className={styles.monthBar}>
            {months.map(m => (
              <button key={m} className={styles.monthChip} onClick={() => scrollToMonth(m)}>
                {m.slice(2).replace('-', '.')}
              </button>
            ))}
          </div>
        )}

        {processing.isProcessing && (
          <div className={styles.processingBanner}>
            <div className={styles.processingSpinner} />
            <span>
              {processing.current
                ? `'${processing.current.originalName}' 처리 중...`
                : '처리 대기 중...'}
              {processing.queueCount > 0 && ` (대기 ${processing.queueCount}개)`}
            </span>
          </div>
        )}

        {processing.recentErrors.map(err => (
          <div key={err.filename} className={styles.errorBanner}>
            <span className={styles.errorText}>
              <b>'{err.originalName}' 올리기 실패{err.count > 1 ? ` (${err.count}번)` : ''}</b>
              <small>{uploadFailReason(err.error)}</small>
            </span>
            <button className={styles.errorDismiss} onClick={() => processing.dismissError(err.filename)}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                <path d="M18 6L6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
        ))}

        {loading ? (
          <div className={styles.loading}>불러오는 중...</div>
        ) : loadError ? (
          <div className="app-error-state" role="alert">
            <div className="app-error-icon" aria-hidden="true">
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            </div>
            <p className="app-error-title">불러오지 못했어요</p>
            <p className="app-error-desc">잠시 후 다시 시도해 주세요</p>
            <button type="button" className="app-error-retry" onClick={handleRetryLoad}>다시 시도</button>
          </div>
        ) : items.length === 0 ? (
          <div className={styles.empty}>
            <p>{sort === 'favorites' ? '즐겨찾기한 사진이 없어요' : '아직 사진이 없어요'}</p>
            {UPLOAD_ENABLED && sort !== 'favorites' && <button onClick={() => openUpload()}>첫 사진 올리기</button>}
          </div>
        ) : (
          <MediaGrid
            items={items}
            onItemClick={handleItemClick}
            onLoadMore={handleLoadMore}
            hasMore={!!nextCursor}
            loadMoreError={loadMoreError}
            onRetryLoadMore={handleLoadMore}
            onLoadNewer={handleLoadNewer}
            hasNewer={sort === 'recent' && !!prevCursor}
            sort={sort}
            columns={columns}
            selectMode={selectMode}
            selectedIds={selectedIds}
            onLongPress={canShare ? enterSelectMode : undefined}
            isAdmin={user.role === 'master'}
            canNote={!!user.notesEnabled}
            events={events}
            onEventsChange={refetchEvents}
          />
        )}

        {/* 빠른 날짜 이동: 사이드 스크러버 + 캘린더 */}
        {sort === 'recent' && items.length > 0 && (
          <DateScrubber
            items={items}
            events={events}
            babyBirth="2026-02-19"
            getScrollEl={getScrollEl}
            hasMore={!!nextCursor}
            allMonths={allMonths}
            onJumpToMonth={jumpToMonth}
            allDays={allDays}
            onJumpToDay={jumpToDay}
          />
        )}
        {jumping && (
          <div style={{ position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', zIndex: 1100, background: '#1c1c1e', color: '#fff', padding: '10px 18px', borderRadius: 999, fontSize: 13, fontWeight: 700, boxShadow: '0 4px 16px rgba(0,0,0,0.25)' }}>
            과거 사진 불러오는 중…
          </div>
        )}
      </main>

      {/* 선택 모드 하단 바 */}
      {selectMode && (
        <div className={styles.selectBar}>
          <span className={styles.selectCount}>{selectedIds.size}개 선택됨</span>
          <div className={styles.selectActions}>
          <button className={styles.clearSelBtn} onClick={exitSelectMode} title="선택 해제">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M18 6 6 18M6 6l12 12" /></svg>
            <span>선택해제</span>
          </button>
          <button
            className={styles.playBtn}
            onClick={playSelected}
            disabled={selectedIds.size === 0}
            title="선택 항목 반복재생"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
            <span>재생</span>
          </button>
          <button
            className={styles.downloadBtn}
            onClick={downloadSelected}
            disabled={selectedIds.size === 0}
            title="선택 항목 다운로드"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3" /></svg>
            <span>다운로드</span>
          </button>
          <button
            className={styles.shareBtn}
            onClick={handleShare}
            disabled={selectedIds.size === 0 || sharing}
          >
            {sharing ? (
              <><div className={styles.shareBtnSpinner} /><span>공유 중</span></>
            ) : (
              <><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" />
                <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" /><line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
              </svg><span>공유</span></>
            )}
          </button>
          </div>
        </div>
      )}

      {/* 모바일 FAB */}
      {UPLOAD_ENABLED && !selectMode && (
        <button className={styles.fab} onClick={() => openUpload()}>
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
      )}

      {/* 업로드 진행 미니 토스트 (모달 닫은 후에도 표시) */}
      {!showUpload && uploadQueue.activeCount > 0 && (
        <div className={styles.uploadToast} onClick={() => openUpload()}>
          <div className={styles.toastSpinner} />
          <span>
            {uploadQueue.doneCount}/{uploadQueue.totalCount} 업로드 중...
          </span>
          {uploadQueue.currentFile && (
            <div className={styles.toastProgress}>
              <div className={styles.toastProgressFill} style={{ width: `${uploadQueue.currentFile.progress}%` }} />
            </div>
          )}
        </div>
      )}

      {lightboxIndex !== null && (shuffledItems ?? items)[lightboxIndex] && (
        <Suspense fallback={null}>
          <MediaViewer
            items={shuffledItems ?? items}
            index={lightboxIndex}
            user={user}
            onClose={closeLightbox}
            onNavigate={setLightboxIndex}
            onDelete={handleDelete}
            onGone={handleGone}
            onLikeToggle={handleLikeToggle}
            onFavoriteToggle={handleFavoriteToggle}
            onDateChange={handleDateChange}
            onCommentCountChange={handleCommentCountChange}
            onNoteChange={handleNoteChange}
            initialSlideshow={!!shuffledItems}
            hasMore={randomSession ? !!randomSession.nextCursor : (!shuffledItems && !!nextCursor)}
            onLoadMore={randomSession ? handleLoadMoreRandom : handleLoadMore}
            events={events}
          />
        </Suspense>
      )}

      {showUpload && (
        <Suspense fallback={null}>
          <UploadModal
            uploadQueue={uploadQueue}
            onClose={closeUpload}
          />
        </Suspense>
      )}

      {showAdmin && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 1200, background: 'var(--color-bg)', overflowY: 'auto' }}>
          <Suspense fallback={null}>
            <Admin user={user} onBack={() => setShowAdmin(false)} />
          </Suspense>
        </div>
      )}

      {showXmas && xmasData?.active && (
        <Suspense fallback={null}>
          <XmasTreeModal
            initialData={xmasData}
            onUpdate={setXmasData}
            onClose={() => setShowXmas(false)}
            onGoToDate={date => { setShowXmas(false); void jumpToDay(date); }}
          />
        </Suspense>
      )}
    </div>
  );
}
