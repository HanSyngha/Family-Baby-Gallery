import {
  lazy,
  Suspense,
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useRef,
  useMemo,
  type KeyboardEvent as ReactKeyboardEvent,
  type CSSProperties,
} from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import {
  api,
  ApiError,
  type User,
  type MediaItem,
  type NoteInfo,
  type NoteRevision,
  type ResolvedNoteMedia,
  type DayNotePhoto,
} from '../api';
import { useBackClose } from '../hooks/useBackClose';
const MediaViewer = lazy(() => import('../components/MediaViewer'));
import { showToast } from '../components/ui/Toast';
import {
  MAX_STORY_LEN,
  MAX_STORY_PHOTOS,
  type StoryBlock,
  makeTextBlock,
  makePhotoBlock,
  parseStory,
  serializeStory,
  countStoryPhotos,
  extractPhotoKeys,
  formatStoryReadablePreview,
  isValidStoryDate,
  formatStoryDateHeading,
  formatStoryDateShort,
  formatLastEditedTime,
} from '../lib/storyFormat';
import './DayStory.css';

interface Props {
  user: User;
}

interface StoredDraft {
  text: string;
  savedAt: number;
  baseUpdatedAt: string | null;
}

const DRAFT_PREFIX = 'day_story_draft:';
const DRAFT_DEBOUNCE_MS = 600;

function readDraft(date: string): StoredDraft | null {
  try {
    const raw = localStorage.getItem(DRAFT_PREFIX + date);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDraft>;
    if (typeof parsed?.text !== 'string') return null;
    return {
      text: parsed.text,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.now(),
      baseUpdatedAt:
        typeof parsed.baseUpdatedAt === 'string' || parsed.baseUpdatedAt === null
          ? parsed.baseUpdatedAt
          : null,
    };
  } catch {
    return null;
  }
}

function writeDraft(date: string, text: string, baseUpdatedAt: string | null): void {
  try {
    const payload: StoredDraft = { text, savedAt: Date.now(), baseUpdatedAt };
    localStorage.setItem(DRAFT_PREFIX + date, JSON.stringify(payload));
  } catch {
    /* 저장소 용량 초과 · 사생활 보호 모드 무시 */
  }
}

function clearDraft(date: string): void {
  try {
    localStorage.removeItem(DRAFT_PREFIX + date);
  } catch {
    /* 무시 */
  }
}

function ensureEditableBlocks(parsed: StoryBlock[]): StoryBlock[] {
  if (parsed.length === 0) return [makeTextBlock('')];
  const last = parsed[parsed.length - 1];
  if (last.type === 'photo') return [...parsed, makeTextBlock('')];
  return parsed;
}

function photoAspectStyle(width: number | null, height: number | null): CSSProperties {
  if (width && height && width > 0 && height > 0) {
    const r = width / height;
    if (r >= 0.45 && r <= 2.5) return { aspectRatio: `${width} / ${height}` };
    const clamped = Math.max(0.45, Math.min(2.5, r));
    return { aspectRatio: `${clamped.toFixed(3)}` };
  }
  return { aspectRatio: '4 / 3' };
}

interface AutoTextareaProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className: string;
  disabled?: boolean;
  ariaLabel?: string;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  inputRef?: (el: HTMLTextAreaElement | null) => void;
  onKeyDown?: (e: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
  onCursorUpdate?: (el: HTMLTextAreaElement) => void;
}

function AutoTextarea({
  value,
  onChange,
  placeholder,
  className,
  disabled,
  ariaLabel,
  scrollContainerRef,
  inputRef,
  onKeyDown,
  onCursorUpdate,
}: AutoTextareaProps) {
  const localRef = useRef<HTMLTextAreaElement | null>(null);

  const resize = useCallback(() => {
    const el = localRef.current;
    if (!el) return;
    const sc = scrollContainerRef.current;
    const prevTop = sc ? sc.scrollTop : 0;
    el.style.height = 'auto';
    el.style.height = `${Math.max(el.scrollHeight, 32)}px`;
    if (sc) sc.scrollTop = prevTop;
  }, [scrollContainerRef]);

  useLayoutEffect(() => {
    resize();
  }, [value, resize]);

  useEffect(() => {
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [resize]);

  return (
    <textarea
      ref={(el) => {
        localRef.current = el;
        inputRef?.(el);
      }}
      rows={1}
      className={className}
      value={value}
      disabled={disabled}
      placeholder={placeholder}
      aria-label={ariaLabel}
      onChange={(e) => {
        onChange(e.target.value);
        onCursorUpdate?.(e.currentTarget);
      }}
      onFocus={(e) => onCursorUpdate?.(e.currentTarget)}
      onClick={(e) => onCursorUpdate?.(e.currentTarget)}
      onKeyUp={(e) => onCursorUpdate?.(e.currentTarget)}
      onSelect={(e) => onCursorUpdate?.(e.currentTarget)}
      onBlur={(e) => onCursorUpdate?.(e.currentTarget)}
      onKeyDown={onKeyDown}
    />
  );
}

function StoryMediaFrame({
  media,
  alt,
}: {
  media: ResolvedNoteMedia;
  alt: string;
}) {
  const [fallback300, setFallback300] = useState(false);
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    setFallback300(false);
    setBroken(false);
  }, [media.mediaId]);

  if (broken) {
    return (
      <div className="ds-photoUnavailable">
        <UnavailablePhotoIcon />
        <span>이 앱에서 볼 수 없는 사진</span>
      </div>
    );
  }

  const src = fallback300
    ? api.thumbUrl(media.mediaId)
    : api.thumbUrl(media.mediaId, undefined, 1280);

  return (
    <div style={photoAspectStyle(media.width, media.height)}>
      <img
        src={src}
        alt={alt}
        className="ds-photoImg"
        loading="lazy"
        decoding="async"
        onError={() => {
          if (!fallback300) setFallback300(true);
          else setBroken(true);
        }}
      />
      {media.type === 'video' && (
        <div className="ds-videoBadge" aria-hidden="true">
          <span className="ds-videoPlayCircle">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
              <polygon points="7 4 20 12 7 20 7 4" />
            </svg>
          </span>
        </div>
      )}
    </div>
  );
}

export default function DayStory({ user }: Props) {
  const { date = '' } = useParams<{ date: string }>();
  const navigate = useNavigate();
  const validDate = isValidStoryDate(date);

  const [mode, setMode] = useState<'read' | 'edit'>('read');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const [serverNote, setServerNote] = useState<NoteInfo | null>(null);
  const [baseUpdatedAt, setBaseUpdatedAt] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [blocks, setBlocks] = useState<StoryBlock[]>(() => [makeTextBlock('')]);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<NoteInfo | null>(null);
  const [pendingDraft, setPendingDraft] = useState<StoredDraft | null>(null);

  // 키 -> 이 앱의 미디어 정보 (undefined = 조회 전/중, null = 이 앱에서 볼 수 없음)
  const [resolvedMap, setResolvedMap] = useState<Record<string, ResolvedNoteMedia | null>>({});
  const resolvedRef = useRef<Record<string, ResolvedNoteMedia | null>>({});
  resolvedRef.current = resolvedMap;
  const resolvingKeysRef = useRef<Set<string>>(new Set());

  // 사진 선택 트레이
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dayPhotos, setDayPhotos] = useState<DayNotePhoto[] | null>(null);
  const [dayPhotosLoading, setDayPhotosLoading] = useState(false);
  const [dayPhotosError, setDayPhotosError] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);

  // 이전 기록 트레이
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyItems, setHistoryItems] = useState<NoteRevision[]>([]);

  // 읽기 모드 MediaViewer
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);

  // 키보드/visualViewport 대응
  const [viewport, setViewport] = useState<{ top: number; height: number; keyboardOpen: boolean } | null>(null);

  const bodyRef = useRef<HTMLDivElement>(null);
  const titleElRef = useRef<HTMLTextAreaElement | null>(null);
  const textRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());
  const cursorRef = useRef<{ blockId: string; start: number; end: number } | null>(null);
  const pendingFocusRef = useRef<{ blockId: string; pos: number } | null>(null);
  const dirtyRef = useRef(false);
  const draftTimerRef = useRef<number | null>(null);
  const latestDraftStateRef = useRef<{ title: string; blocks: StoryBlock[]; serverText: string; baseUpdatedAt: string | null }>({
    title: '',
    blocks: [],
    serverText: '',
    baseUpdatedAt: null,
  });

  latestDraftStateRef.current = {
    title,
    blocks,
    serverText: serverNote?.text ?? '',
    baseUpdatedAt,
  };

  const closePage = useCallback(() => {
    if (history.state && typeof history.state.idx === 'number' && history.state.idx > 0) {
      navigate(-1);
    } else {
      navigate('/', { replace: true });
    }
  }, [navigate]);

  const closePicker = useCallback(() => {
    setPickerOpen(false);
    setSelectedKeys([]);
  }, []);

  const closeHistory = useCallback(() => {
    setHistoryOpen(false);
  }, []);

  const closeViewer = useCallback(() => {
    setViewerIndex(null);
  }, []);

  useBackClose(pickerOpen, closePicker, 'story-picker');
  useBackClose(historyOpen, closeHistory, 'story-history');
  useBackClose(viewerIndex !== null, closeViewer, 'story-viewer');

  // 배경 문서 스크롤 잠금
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  // visualViewport로 키보드 높이 추적 (안드로이드 WebView / iOS Safari)
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    let maxSeenHeight = Math.max(window.innerHeight, vv.height);
    const sync = () => {
      if (vv.height > maxSeenHeight) maxSeenHeight = vv.height;
      if (Math.abs(window.innerHeight - maxSeenHeight) > 250 && vv.height >= window.innerHeight - 20) {
        maxSeenHeight = Math.max(window.innerHeight, vv.height);
      }
      const keyboardOpen = maxSeenHeight - vv.height > 120;
      setViewport({
        top: Math.max(0, Math.round(vv.offsetTop)),
        height: Math.round(vv.height),
        keyboardOpen,
      });
    };
    sync();
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    window.addEventListener('resize', sync);
    return () => {
      vv.removeEventListener('resize', sync);
      vv.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
    };
  }, []);

  // 키보드가 올라왔을 때 포커스된 입력란이 툴바 뒤에 가려지지 않게 스크롤 보정
  useEffect(() => {
    if (!viewport?.keyboardOpen) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && bodyRef.current?.contains(active)) {
      const raf = requestAnimationFrame(() => {
        active.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [viewport?.height, viewport?.keyboardOpen]);

  // 필요한 사진 키만 묶어서 /api/notes/resolve 호출
  const ensureResolvedKeys = useCallback(async (keys: string[]) => {
    const missing = keys.filter(
      k => !(k in resolvedRef.current) && !resolvingKeysRef.current.has(k),
    );
    if (missing.length === 0) return;
    for (const k of missing) resolvingKeysRef.current.add(k);
    try {
      const res = await api.resolveNotePhotos(missing);
      setResolvedMap(prev => ({ ...prev, ...(res.map || {}) }));
    } catch {
      /* 실패 시 다음 렌더/재시도에서 다시 조회할 수 있게 캐시하지 않음 */
    } finally {
      for (const k of missing) resolvingKeysRef.current.delete(k);
    }
  }, []);

  // 초기 하루 이야기 불러오기
  const fetchDayStory = useCallback(async () => {
    if (!validDate) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(false);
    setConflict(null);
    dirtyRef.current = false;

    try {
      const fresh = await api.getDayNote(date);
      setServerNote(fresh);
      setBaseUpdatedAt(fresh.updatedAt ?? null);

      const parsed = parseStory(fresh.text);
      setTitle(parsed.title);
      setBlocks(ensureEditableBlocks(parsed.blocks));
      setMode(fresh.text && fresh.text.trim() ? 'read' : 'edit');

      const keys = extractPhotoKeys(parsed.blocks);
      if (keys.length > 0) void ensureResolvedKeys(keys);

      const stored = readDraft(date);
      if (stored) {
        if (stored.text.trim() === (fresh.text ?? '').trim()) {
          clearDraft(date);
          setPendingDraft(null);
        } else {
          setPendingDraft(stored);
        }
      } else {
        setPendingDraft(null);
      }
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [date, validDate, ensureResolvedKeys]);

  useEffect(() => {
    setDayPhotos(null);
    setDayPhotosError(false);
    setResolvedMap({});
    resolvingKeysRef.current.clear();
    void fetchDayStory();
  }, [fetchDayStory]);

  // 블록에 새 사진 키가 생기면 자동 resolve
  const blockPhotoKeys = useMemo(() => extractPhotoKeys(blocks), [blocks]);
  useEffect(() => {
    if (blockPhotoKeys.length > 0) {
      void ensureResolvedKeys(blockPhotoKeys);
    }
  }, [blockPhotoKeys, ensureResolvedKeys]);

  // 읽기 모드용 파싱 결과 (서버 확정본 기준)
  const readParsed = useMemo(() => parseStory(serverNote?.text), [serverNote?.text]);
  useEffect(() => {
    const keys = extractPhotoKeys(readParsed.blocks);
    if (keys.length > 0) void ensureResolvedKeys(keys);
  }, [readParsed.blocks, ensureResolvedKeys]);

  // 임시 저장 flush
  const flushDraftNow = useCallback(() => {
    if (!validDate || !dirtyRef.current) return;
    const { title: t, blocks: b, serverText, baseUpdatedAt: base } = latestDraftStateRef.current;
    const serialized = serializeStory(t, b);
    if (serialized === serverText.trim()) {
      clearDraft(date);
    } else {
      writeDraft(date, serialized, base);
    }
  }, [date, validDate]);

  // 입력이 멈추면 localStorage에 자동 임시 저장
  useEffect(() => {
    if (!validDate || mode !== 'edit' || !dirtyRef.current) return;
    if (draftTimerRef.current !== null) window.clearTimeout(draftTimerRef.current);
    draftTimerRef.current = window.setTimeout(() => {
      draftTimerRef.current = null;
      flushDraftNow();
    }, DRAFT_DEBOUNCE_MS);
    return () => {
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
    };
  }, [title, blocks, mode, validDate, flushDraftNow]);

  // 페이지를 떠나거나 숨겨질 때 미저장 초안 즉시 기록
  useEffect(() => {
    const onHide = () => flushDraftNow();
    const onVis = () => {
      if (document.visibilityState === 'hidden') flushDraftNow();
    };
    window.addEventListener('pagehide', onHide);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('pagehide', onHide);
      document.removeEventListener('visibilitychange', onVis);
      flushDraftNow();
    };
  }, [flushDraftNow]);

  // 문단 분할·병합 후 커서 복원
  useLayoutEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    pendingFocusRef.current = null;
    const el = textRefs.current.get(pending.blockId);
    if (!el) return;
    el.focus();
    const pos = Math.max(0, Math.min(pending.pos, el.value.length));
    try {
      el.setSelectionRange(pos, pos);
    } catch {}
    cursorRef.current = { blockId: pending.blockId, start: pos, end: pos };
    requestAnimationFrame(() => {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }, [blocks, mode]);

  // Esc로 트레이/이전 기록 닫기
  useEffect(() => {
    if (!pickerOpen && !historyOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (pickerOpen) closePicker();
        else if (historyOpen) closeHistory();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [pickerOpen, historyOpen, closePicker, closeHistory]);

  const enterEditMode = useCallback(() => {
    const parsed = parseStory(serverNote?.text);
    setTitle(parsed.title);
    setBlocks(ensureEditableBlocks(parsed.blocks));
    setBaseUpdatedAt(serverNote?.updatedAt ?? null);
    setConflict(null);
    dirtyRef.current = false;
    setMode('edit');
  }, [serverNote]);

  const exitEditToRead = useCallback(() => {
    if (dirtyRef.current) {
      flushDraftNow();
      const stored = readDraft(date);
      if (stored && stored.text.trim() !== (serverNote?.text ?? '').trim()) {
        setPendingDraft(stored);
      }
    }
    setConflict(null);
    setMode('read');
  }, [date, flushDraftNow, serverNote?.text]);

  const handleResumeDraft = useCallback(() => {
    if (!pendingDraft) return;
    const parsed = parseStory(pendingDraft.text);
    setTitle(parsed.title);
    setBlocks(ensureEditableBlocks(parsed.blocks));
    setBaseUpdatedAt(pendingDraft.baseUpdatedAt);
    setPendingDraft(null);
    setConflict(null);
    dirtyRef.current = true;
    setMode('edit');
    const keys = extractPhotoKeys(parsed.blocks);
    if (keys.length > 0) void ensureResolvedKeys(keys);
  }, [pendingDraft, ensureResolvedKeys]);

  const handleDiscardDraft = useCallback(() => {
    clearDraft(date);
    setPendingDraft(null);
  }, [date]);

  const handleTitleChange = (val: string) => {
    dirtyRef.current = true;
    setTitle(val.replace(/\r?\n/g, ' '));
  };

  const handleTextBlockChange = (blockId: string, val: string) => {
    dirtyRef.current = true;
    setBlocks(prev => prev.map(b => (b.id === blockId && b.type === 'text' ? { ...b, text: val } : b)));
  };

  const handleTextKeyDown = (idx: number, block: StoryBlock & { type: 'text' }, e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSave(false);
      return;
    }

    if (e.key !== 'Backspace') return;
    const el = e.currentTarget;
    if (el.selectionStart !== 0 || el.selectionEnd !== 0) return;
    if (idx === 0) return;

    const prev = blocks[idx - 1];
    if (prev.type === 'text') {
      e.preventDefault();
      dirtyRef.current = true;
      const joinPos = prev.text.length;
      const merged = prev.text + block.text;
      setBlocks(cur => {
        const next = cur.slice();
        next[idx - 1] = { ...prev, text: merged };
        next.splice(idx, 1);
        return next;
      });
      pendingFocusRef.current = { blockId: prev.id, pos: joinPos };
    } else if (prev.type === 'photo') {
      // 사진 블록은 × 로만 지운다.
      if (block.text === '') {
        e.preventDefault();
        if (idx < blocks.length - 1) {
          dirtyRef.current = true;
          const earlierText = (() => {
            for (let j = idx - 2; j >= 0; j -= 1) {
              if (blocks[j].type === 'text') return blocks[j] as StoryBlock & { type: 'text' };
            }
            return null;
          })();
          setBlocks(cur => cur.filter((_, i) => i !== idx));
          if (earlierText) {
            pendingFocusRef.current = { blockId: earlierText.id, pos: earlierText.text.length };
          }
        }
      }
    }
  };

  const handleRemovePhoto = (idx: number) => {
    dirtyRef.current = true;
    setBlocks(prev => {
      const next = prev.filter((_, i) => i !== idx);
      if (next.length === 0) return [makeTextBlock('')];
      const cleaned: StoryBlock[] = [];
      for (const b of next) {
        const prevB = cleaned[cleaned.length - 1];
        if (b.type === 'text' && b.text === '' && prevB && prevB.type === 'text' && prevB.text === '') {
          continue;
        }
        cleaned.push(b);
      }
      return cleaned.length > 0 ? cleaned : [makeTextBlock('')];
    });
  };

  const handleMoveBlock = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= blocks.length) return;
    dirtyRef.current = true;
    setBlocks(prev => {
      const next = prev.slice();
      const tmp = next[idx];
      next[idx] = next[target];
      next[target] = tmp;
      return next;
    });
  };

  const handleTailTap = () => {
    const last = blocks[blocks.length - 1];
    if (last && last.type === 'text') {
      const el = textRefs.current.get(last.id);
      if (el) {
        el.focus();
        const len = el.value.length;
        try { el.setSelectionRange(len, len); } catch {}
        cursorRef.current = { blockId: last.id, start: len, end: len };
      }
      return;
    }
    const nb = makeTextBlock('');
    setBlocks(prev => [...prev, nb]);
    pendingFocusRef.current = { blockId: nb.id, pos: 0 };
  };

  // 그날 사진 불러오기 (트레이 열 때 1회 로드)
  const loadDayPhotos = useCallback(async () => {
    if (!validDate) return;
    setDayPhotosLoading(true);
    setDayPhotosError(false);
    try {
      const res = await api.getDayNotePhotos(date);
      setDayPhotos(res.items || []);
    } catch {
      setDayPhotosError(true);
    } finally {
      setDayPhotosLoading(false);
    }
  }, [date, validDate]);

  const handleOpenPicker = () => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    setSelectedKeys([]);
    setPickerOpen(true);
    if (dayPhotos === null && !dayPhotosLoading) {
      void loadDayPhotos();
    }
  };

  const currentPhotoCount = useMemo(() => countStoryPhotos(blocks), [blocks]);
  const insertedKeySet = useMemo(() => new Set(blockPhotoKeys), [blockPhotoKeys]);

  const togglePickPhoto = (key: string) => {
    setSelectedKeys(prev => {
      const idx = prev.indexOf(key);
      if (idx >= 0) return prev.filter(k => k !== key);
      if (currentPhotoCount + prev.length >= MAX_STORY_PHOTOS) {
        showToast(`사진은 최대 ${MAX_STORY_PHOTOS}장까지 넣을 수 있어요`, 'info');
        return prev;
      }
      return [...prev, key];
    });
  };

  const handleInsertSelected = () => {
    if (selectedKeys.length === 0) return;

    if (dayPhotos && dayPhotos.length > 0) {
      const byKey = new Map(dayPhotos.map(p => [p.key, p]));
      const patch: Record<string, ResolvedNoteMedia> = {};
      for (const k of selectedKeys) {
        const p = byKey.get(k);
        if (p) {
          patch[k] = {
            mediaId: p.mediaId,
            type: p.type,
            width: p.width,
            height: p.height,
          };
        }
      }
      if (Object.keys(patch).length > 0) {
        setResolvedMap(prev => ({ ...prev, ...patch }));
      }
    }

    const newPhotos = selectedKeys.map(k => makePhotoBlock(k));
    const cursor = cursorRef.current;
    dirtyRef.current = true;

    let focusTarget: { blockId: string; pos: number } | null = null;
    const prev = blocks;
    let nextBlocks: StoryBlock[];

    const targetIdx = cursor
      ? prev.findIndex(b => b.id === cursor.blockId && b.type === 'text')
      : -1;

    if (targetIdx >= 0) {
      const tb = prev[targetIdx] as StoryBlock & { type: 'text' };
      const start = Math.max(0, Math.min(cursor!.start, tb.text.length));
      const end = Math.max(start, Math.min(cursor!.end, tb.text.length));
      const before = tb.text.slice(0, start).replace(/[ \t]+$/, '').replace(/\n+$/, '');
      const after = tb.text.slice(end).replace(/^[ \t]+/, '').replace(/^\n+/, '');

      const inserted: StoryBlock[] = [];
      if (before) inserted.push({ ...tb, text: before });
      inserted.push(...newPhotos);

      if (after) {
        const afterBlock = makeTextBlock(after);
        inserted.push(afterBlock);
        focusTarget = { blockId: afterBlock.id, pos: 0 };
      } else if (prev[targetIdx + 1]?.type === 'text') {
        focusTarget = { blockId: prev[targetIdx + 1].id, pos: 0 };
      } else {
        const tailBlock = makeTextBlock('');
        inserted.push(tailBlock);
        focusTarget = { blockId: tailBlock.id, pos: 0 };
      }

      nextBlocks = [...prev.slice(0, targetIdx), ...inserted, ...prev.slice(targetIdx + 1)];
    } else {
      const last = prev[prev.length - 1];
      if (last && last.type === 'text' && last.text.trim() === '') {
        focusTarget = { blockId: last.id, pos: 0 };
        nextBlocks = [...prev.slice(0, -1), ...newPhotos, last];
      } else {
        const tailBlock = makeTextBlock('');
        focusTarget = { blockId: tailBlock.id, pos: 0 };
        nextBlocks = [...prev, ...newPhotos, tailBlock];
      }
    }

    if (focusTarget) pendingFocusRef.current = focusTarget;
    setBlocks(nextBlocks);
    closePicker();
  };

  // 저장 (PUT)
  const performPut = useCallback(async (rawText: string, forceOverwrite: boolean, isRestore = false) => {
    if (saving || !validDate) return;
    const cleaned = rawText.trim();
    if (cleaned.length > MAX_STORY_LEN) {
      showToast(`${MAX_STORY_LEN}자 이내로 입력해 주세요`, 'error');
      return;
    }
    const parsedForCheck = parseStory(cleaned);
    if (countStoryPhotos(parsedForCheck.blocks) > MAX_STORY_PHOTOS) {
      showToast(`사진은 최대 ${MAX_STORY_PHOTOS}장까지 넣을 수 있어요`, 'error');
      return;
    }

    setSaving(true);
    setConflict(null);

    try {
      const base = forceOverwrite ? undefined : baseUpdatedAt;
      const saved = await api.saveDayNote(date, cleaned, base);

      dirtyRef.current = false;
      clearDraft(date);
      setPendingDraft(null);
      setServerNote(saved);
      setBaseUpdatedAt(saved.updatedAt ?? null);

      const nextParsed = parseStory(saved.text);
      setTitle(nextParsed.title);
      setBlocks(ensureEditableBlocks(nextParsed.blocks));

      const keys = extractPhotoKeys(nextParsed.blocks);
      if (keys.length > 0) void ensureResolvedKeys(keys);

      if (isRestore) {
        showToast('이전 기록으로 되돌렸어요', 'info');
      } else if (!saved.text) {
        showToast('하루 이야기를 비웠어요', 'info');
      } else {
        showToast('저장했어요', 'info');
      }
      setMode('read');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const current: NoteInfo = err.data?.current ?? { text: null };
        setConflict(current);
        setServerNote(current);
        if (isRestore) {
          const restoredParsed = parseStory(cleaned);
          setTitle(restoredParsed.title);
          setBlocks(ensureEditableBlocks(restoredParsed.blocks));
          dirtyRef.current = true;
          setMode('edit');
          setHistoryOpen(false);
        }
      } else {
        showToast(err instanceof ApiError ? err.message : '저장에 실패했어요. 다시 시도해 주세요', 'error');
      }
    } finally {
      setSaving(false);
    }
  }, [saving, validDate, baseUpdatedAt, date, ensureResolvedKeys]);

  const handleSave = useCallback((forceOverwrite = false) => {
    const serialized = serializeStory(title, blocks);
    return performPut(serialized, forceOverwrite, false);
  }, [title, blocks, performPut]);

  const handleUsePartnerNote = () => {
    if (!conflict) return;
    dirtyRef.current = false;
    clearDraft(date);
    setPendingDraft(null);
    setServerNote(conflict);
    setBaseUpdatedAt(conflict.updatedAt ?? null);
    const parsed = parseStory(conflict.text);
    setTitle(parsed.title);
    setBlocks(ensureEditableBlocks(parsed.blocks));
    setConflict(null);
    const keys = extractPhotoKeys(parsed.blocks);
    if (keys.length > 0) void ensureResolvedKeys(keys);
    setMode(conflict.text ? 'read' : 'edit');
  };

  // 이전 기록 조회
  const handleOpenHistory = async () => {
    if (!validDate) return;
    setHistoryOpen(true);
    setHistoryLoading(true);
    try {
      const res = await api.getNoteHistory({ kind: 'day', date });
      setHistoryItems(res.items || []);
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '이전 기록을 불러오지 못했어요', 'error');
    } finally {
      setHistoryLoading(false);
    }
  };

  // 읽기 모드에서 MediaViewer로 열 수 있는 사진 목록 (중복 mediaId 제거, 등장 순)
  const viewerItems = useMemo<MediaItem[]>(() => {
    const seen = new Set<number>();
    const list: MediaItem[] = [];
    for (const b of readParsed.blocks) {
      if (b.type !== 'photo') continue;
      const m = resolvedMap[b.key];
      if (!m || seen.has(m.mediaId)) continue;
      seen.add(m.mediaId);
      list.push({
        id: m.mediaId,
        type: m.type,
        width: m.width,
        height: m.height,
      } as unknown as MediaItem);
    }
    return list;
  }, [readParsed.blocks, resolvedMap]);

  const openPhotoInViewer = (mediaId: number) => {
    const idx = viewerItems.findIndex(item => item.id === mediaId);
    if (idx >= 0) setViewerIndex(idx);
  };

  const handleViewerDelete = useCallback(async (id: number) => {
    await api.deleteMedia(id);
    setResolvedMap(prev => {
      const next = { ...prev };
      for (const k of Object.keys(next)) {
        if (next[k]?.mediaId === id) next[k] = null;
      }
      return next;
    });
    setDayPhotos(prev => (prev ? prev.filter(p => p.mediaId !== id) : prev));
    const remaining = viewerItems.filter(it => it.id !== id).length;
    if (remaining === 0) setViewerIndex(null);
    else setViewerIndex(prev => (prev === null ? null : Math.min(prev, remaining - 1)));
  }, [viewerItems]);

  const serializedLen = useMemo(() => (mode === 'edit' ? serializeStory(title, blocks).length : 0), [mode, title, blocks]);
  const willDelete = mode === 'edit' && !!serverNote?.text && serializedLen === 0;
  const lastEditTime = formatLastEditedTime(serverNote?.updatedAt, date);
  const rootStyle: CSSProperties | undefined = viewport
    ? { top: `${viewport.top}px`, height: `${viewport.height}px` }
    : undefined;

  return (
    <div
      className={`ds-root ${viewport?.keyboardOpen ? 'ds-kbOpen' : ''}`}
      style={rootStyle}
      data-no-tab-swipe
    >
      {/* 상단 바 */}
      <header className="ds-header">
        <div className="ds-headerInner">
          <button
            type="button"
            className="ds-backBtn"
            onClick={() => {
              flushDraftNow();
              closePage();
            }}
            aria-label="뒤로"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M15 18l-6-6 6-6" />
            </svg>
          </button>

          <span className="ds-headerDate">
            {validDate ? formatStoryDateShort(date) : '하루 이야기'}
          </span>

          <span className="ds-headerSpacer" />

          {validDate && !loading && !loadError && (
            <div className="ds-headerActions">
              {mode === 'read' ? (
                <>
                  <button
                    type="button"
                    className="ds-ghostBtn"
                    onClick={() => void handleOpenHistory()}
                  >
                    이전 기록
                  </button>
                  <button
                    type="button"
                    className="ds-editBtn"
                    onClick={enterEditMode}
                  >
                    고치기
                  </button>
                </>
              ) : (
                <>
                  {(serializedLen >= 18000 || currentPhotoCount > 0) && (
                    <span className={`ds-counterPill ${serializedLen > MAX_STORY_LEN || currentPhotoCount >= MAX_STORY_PHOTOS ? 'ds-counterWarn' : ''}`}>
                      {serializedLen >= 18000
                        ? `${serializedLen.toLocaleString()}/${MAX_STORY_LEN.toLocaleString()}자`
                        : `사진 ${currentPhotoCount}/${MAX_STORY_PHOTOS}`}
                    </span>
                  )}
                  {serverNote?.text ? (
                    <button
                      type="button"
                      className="ds-ghostBtn"
                      onClick={exitEditToRead}
                      disabled={saving}
                    >
                      보기
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ds-ghostBtn"
                      onClick={() => void handleOpenHistory()}
                      disabled={saving}
                    >
                      이전 기록
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </header>

      {/* 본문 스크롤 */}
      <div className="ds-body" ref={bodyRef}>
        <article className="ds-article">
          {!validDate ? (
            <div className="ds-stateCard">
              <p className="ds-stateTitle">올바르지 않은 날짜예요</p>
              <p className="ds-stateDesc">YYYY-MM-DD 형식의 날짜로 다시 열어 주세요.</p>
              <button type="button" className="ds-stateBtn" onClick={closePage}>
                돌아가기
              </button>
            </div>
          ) : loading ? (
            <div className="ds-skeleton" aria-busy="true" aria-label="불러오는 중">
              <div className="ds-skelBar ds-skelShort" />
              <div className="ds-skelBar ds-skelTitle" />
              <div className="ds-skelBar" />
              <div className="ds-skelBar" style={{ width: '85%' }} />
              <div className="ds-skelBar ds-skelMedia" />
            </div>
          ) : loadError ? (
            <div className="ds-stateCard" role="alert">
              <p className="ds-stateTitle">이야기를 불러오지 못했어요</p>
              <p className="ds-stateDesc">네트워크 상태를 확인한 뒤 다시 시도해 주세요.</p>
              <button type="button" className="ds-stateBtn" onClick={() => void fetchDayStory()}>
                다시 시도
              </button>
            </div>
          ) : (
            <>
              {/* 임시 저장 복구 배너 */}
              {pendingDraft && (
                <div className="ds-banner" role="region" aria-label="저장 안 된 글 안내">
                  <div className="ds-bannerRow">
                    <span className="ds-bannerTitle">저장 안 된 글이 있어요</span>
                  </div>
                  <div className="ds-bannerActions">
                    <button
                      type="button"
                      className="ds-bannerBtn"
                      onClick={handleDiscardDraft}
                    >
                      버리기
                    </button>
                    <button
                      type="button"
                      className="ds-bannerBtn ds-bannerBtnPrimary"
                      onClick={handleResumeDraft}
                    >
                      이어 쓰기
                    </button>
                  </div>
                </div>
              )}

              {/* 409 충돌 배너 */}
              {conflict && (
                <div className="ds-banner" role="alert">
                  <div className="ds-bannerRow">
                    <span className="ds-bannerTitle">
                      {conflict.updatedBy?.name
                        ? `${conflict.updatedBy.name}님이 방금 고쳤어요`
                        : '다른 분이 방금 고쳤어요'}
                    </span>
                    {conflict.updatedAt && (
                      <span className="ds-bannerTime">
                        {formatLastEditedTime(conflict.updatedAt, date)}
                      </span>
                    )}
                  </div>
                  <div className={`ds-bannerPreview ${conflict.text ? '' : 'ds-bannerPreviewEmpty'}`}>
                    {conflict.text ? formatStoryReadablePreview(conflict.text) : '(기록을 비웠어요)'}
                  </div>
                  <div className="ds-bannerActions">
                    <button
                      type="button"
                      className="ds-bannerBtn"
                      onClick={handleUsePartnerNote}
                      disabled={saving}
                    >
                      상대 글 보기
                    </button>
                    <button
                      type="button"
                      className="ds-bannerBtn ds-bannerBtnPrimary"
                      onClick={() => void handleSave(true)}
                      disabled={saving}
                    >
                      내 글로 덮어쓰기
                    </button>
                  </div>
                </div>
              )}

              {mode === 'read' ? (
                /* ── 읽기 모드 ── */
                <>
                  <div className="ds-readHeader">
                    <div className="ds-dateEyebrow">{formatStoryDateHeading(date)}</div>
                    {readParsed.title && (
                      <h1 className="ds-readTitle">{readParsed.title}</h1>
                    )}
                    {serverNote?.text && serverNote.updatedBy && lastEditTime && (
                      <div className="ds-readMeta">
                        <span>마지막: {serverNote.updatedBy.name} · {lastEditTime}</span>
                      </div>
                    )}
                  </div>

                  {!serverNote?.text ? (
                    <div className="ds-readEmpty">
                      <p className="ds-readEmptyText">아직 이 날의 이야기가 없어요.</p>
                      <button type="button" className="ds-stateBtn" onClick={enterEditMode}>
                        이야기 쓰기
                      </button>
                    </div>
                  ) : (
                    <div className="ds-readContent">
                      {readParsed.blocks.map((block) => {
                        if (block.type === 'text') {
                          return (
                            <p key={block.id} className="ds-readPara">
                              {block.text}
                            </p>
                          );
                        }

                        const resolved = resolvedMap[block.key];
                        if (resolved === undefined) {
                          return (
                            <figure key={block.id} className="ds-readFigure">
                              <div className="ds-photoPending" aria-label="사진 불러오는 중" />
                            </figure>
                          );
                        }
                        if (resolved === null) {
                          return (
                            <figure key={block.id} className="ds-readFigure">
                              <div className="ds-photoUnavailable">
                                <UnavailablePhotoIcon />
                                <span>이 앱에서 볼 수 없는 사진</span>
                              </div>
                            </figure>
                          );
                        }
                        return (
                          <figure key={block.id} className="ds-readFigure">
                            <button
                              type="button"
                              className="ds-photoBtn"
                              onClick={() => openPhotoInViewer(resolved.mediaId)}
                              aria-label={resolved.type === 'video' ? '영상 크게 보기' : '사진 크게 보기'}
                            >
                              <StoryMediaFrame
                                media={resolved}
                                alt={resolved.type === 'video' ? '영상 썸네일' : '이야기 사진'}
                              />
                            </button>
                          </figure>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : (
                /* ── 쓰기 모드 (블록 에디터) ── */
                <>
                  <div className="ds-editorDate">{formatStoryDateHeading(date)}</div>

                  <AutoTextarea
                    value={title}
                    onChange={handleTitleChange}
                    placeholder="오늘의 제목"
                    className="ds-titleInput"
                    disabled={saving}
                    ariaLabel="오늘의 제목"
                    scrollContainerRef={bodyRef}
                    inputRef={(el) => {
                      titleElRef.current = el;
                    }}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault();
                        void handleSave(false);
                      } else if (e.key === 'Enter') {
                        e.preventDefault();
                        const firstText = blocks.find(b => b.type === 'text');
                        if (firstText) {
                          const el = textRefs.current.get(firstText.id);
                          el?.focus();
                        }
                      }
                    }}
                  />

                  <div className="ds-blocks">
                    {blocks.map((block, idx) => {
                      if (block.type === 'text') {
                        const isOnlyEmpty = blocks.length === 1 && block.text === '';
                        return (
                          <AutoTextarea
                            key={block.id}
                            value={block.text}
                            onChange={(val) => handleTextBlockChange(block.id, val)}
                            placeholder={
                              idx === 0 || isOnlyEmpty
                                ? '오늘 있었던 일을 편하게 적어 보세요'
                                : '이야기를 이어 적어 보세요'
                            }
                            className="ds-textInput"
                            disabled={saving}
                            ariaLabel={`문단 ${idx + 1}`}
                            scrollContainerRef={bodyRef}
                            inputRef={(el) => {
                              if (el) textRefs.current.set(block.id, el);
                              else textRefs.current.delete(block.id);
                            }}
                            onCursorUpdate={(el) => {
                              cursorRef.current = {
                                blockId: block.id,
                                start: el.selectionStart ?? el.value.length,
                                end: el.selectionEnd ?? el.value.length,
                              };
                            }}
                            onKeyDown={(e) => handleTextKeyDown(idx, block, e)}
                          />
                        );
                      }

                      const resolved = resolvedMap[block.key];
                      const controls = (
                        <div className="ds-photoControls">
                          <button
                            type="button"
                            className="ds-photoCtrlBtn"
                            disabled={saving || idx === 0}
                            onClick={() => handleMoveBlock(idx, -1)}
                            aria-label="위로 옮기기"
                          >
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M12 19V5M5 12l7-7 7 7" />
                            </svg>
                          </button>
                          <button
                            type="button"
                            className="ds-photoCtrlBtn"
                            disabled={saving || idx === blocks.length - 1}
                            onClick={() => handleMoveBlock(idx, 1)}
                            aria-label="아래로 옮기기"
                          >
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M12 5v14M5 12l7 7 7-7" />
                            </svg>
                          </button>
                          <button
                            type="button"
                            className="ds-photoCtrlBtn ds-photoCtrlRemove"
                            disabled={saving}
                            onClick={() => handleRemovePhoto(idx)}
                            aria-label="사진 빼기"
                          >
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                              <path d="M18 6 6 18M6 6l12 12" />
                            </svg>
                          </button>
                        </div>
                      );

                      if (resolved === undefined) {
                        return (
                          <div key={block.id} className="ds-editPhotoCard">
                            <div className="ds-photoPending" aria-label="사진 불러오는 중" />
                            {controls}
                          </div>
                        );
                      }

                      if (resolved === null) {
                        return (
                          <div key={block.id} className="ds-editPhotoUnavailableWrap">
                            <div className="ds-photoUnavailable">
                              <UnavailablePhotoIcon />
                              <span>이 앱에서 볼 수 없는 사진</span>
                            </div>
                            {controls}
                          </div>
                        );
                      }

                      return (
                        <div key={block.id} className="ds-editPhotoCard">
                          <StoryMediaFrame
                            media={resolved}
                            alt={resolved.type === 'video' ? '영상 썸네일' : '이야기 사진'}
                          />
                          {controls}
                        </div>
                      );
                    })}
                  </div>

                  {willDelete && (
                    <p className="ds-deleteHint">비워 두고 저장하면 기록이 지워져요.</p>
                  )}

                  <div className="ds-editorTail" onClick={handleTailTap}>
                    {blocks[blocks.length - 1]?.type === 'photo' && (
                      <span className="ds-editorTailHint">여기를 눌러 이야기를 이어 적어 보세요</span>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </article>
      </div>

      {/* 쓰기 모드 하단 고정 툴바 */}
      {validDate && !loading && !loadError && mode === 'edit' && (
        <div className="ds-toolbar">
          <div className="ds-toolbarInner">
            <button
              type="button"
              className="ds-pickBtn"
              onClick={handleOpenPicker}
              disabled={saving}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                <circle cx="12" cy="13" r="4" />
              </svg>
              <span>사진 넣기</span>
              {currentPhotoCount > 0 && (
                <span className="ds-pickCount">{currentPhotoCount}</span>
              )}
            </button>

            <button
              type="button"
              className="ds-saveBtn"
              onClick={() => void handleSave(false)}
              disabled={saving}
            >
              {saving ? '저장 중...' : '저장'}
            </button>
          </div>
        </div>
      )}

      {/* 그날 사진 선택 트레이 */}
      {pickerOpen && (
        <div
          className="ds-trayBackdrop"
          role="dialog"
          aria-modal="true"
          aria-label="그날 사진 선택"
          onClick={(e) => {
            if (e.target === e.currentTarget) closePicker();
          }}
        >
          <div className="ds-tray" onClick={(e) => e.stopPropagation()}>
            <div className="ds-trayHandle" aria-hidden="true" />
            <div className="ds-trayHeader">
              <div className="ds-trayTitleWrap">
                <h2 className="ds-trayTitle">{formatStoryDateShort(date)} 사진</h2>
                {dayPhotos && dayPhotos.length > 0 && (
                  <span className="ds-traySub">{dayPhotos.length}장</span>
                )}
              </div>
              <button
                type="button"
                className="ds-trayCloseBtn"
                onClick={closePicker}
                aria-label="닫기"
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="ds-trayBody">
              {dayPhotosLoading ? (
                <div className="ds-trayEmpty">사진을 불러오는 중이에요...</div>
              ) : dayPhotosError ? (
                <div className="ds-trayEmpty">
                  <span>사진을 불러오지 못했어요.</span>
                  <button type="button" className="ds-editBtn" onClick={() => void loadDayPhotos()}>
                    다시 시도
                  </button>
                </div>
              ) : !dayPhotos || dayPhotos.length === 0 ? (
                <div className="ds-trayEmpty">이 날 넣을 수 있는 사진이 없어요.</div>
              ) : (
                <div className="ds-photoGrid">
                  {dayPhotos.map((photo) => {
                    const selIdx = selectedKeys.indexOf(photo.key);
                    const isSelected = selIdx >= 0;
                    const alreadyInserted = insertedKeySet.has(photo.key);
                    return (
                      <button
                        key={photo.mediaId}
                        type="button"
                        className={`ds-gridCell ${isSelected ? 'ds-gridCellSelected' : ''}`}
                        onClick={() => togglePickPhoto(photo.key)}
                        aria-pressed={isSelected}
                        aria-label={
                          isSelected
                            ? `${selIdx + 1}번째로 선택됨`
                            : alreadyInserted
                              ? '이미 넣은 사진, 다시 선택 가능'
                              : '사진 선택'
                        }
                      >
                        <img
                          src={api.thumbUrl(photo.mediaId)}
                          alt=""
                          className="ds-gridThumb"
                          loading="lazy"
                          decoding="async"
                        />
                        {photo.type === 'video' && (
                          <span className="ds-gridVideoTag" aria-hidden="true">
                            <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor">
                              <polygon points="7 4 20 12 7 20 7 4" />
                            </svg>
                          </span>
                        )}
                        {isSelected ? (
                          <span className="ds-gridOrderBadge">{selIdx + 1}</span>
                        ) : (
                          <span className="ds-gridUnchecked" aria-hidden="true" />
                        )}
                        {alreadyInserted && (
                          <span className="ds-gridInsertedTag">넣음</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="ds-trayFooter">
              <span className="ds-trayStatus">
                {selectedKeys.length > 0
                  ? `${selectedKeys.length}장 골랐어요`
                  : `넣을 사진을 골라 주세요 (${currentPhotoCount}/${MAX_STORY_PHOTOS})`}
              </span>
              <button
                type="button"
                className="ds-trayInsertBtn"
                disabled={selectedKeys.length === 0}
                onClick={handleInsertSelected}
              >
                {selectedKeys.length > 0 ? `${selectedKeys.length}장 넣기` : '넣기'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 이전 기록 트레이 */}
      {historyOpen && (
        <div
          className="ds-trayBackdrop"
          role="dialog"
          aria-modal="true"
          aria-label="이전 기록"
          onClick={(e) => {
            if (e.target === e.currentTarget && !saving) closeHistory();
          }}
        >
          <div className="ds-tray" onClick={(e) => e.stopPropagation()}>
            <div className="ds-trayHandle" aria-hidden="true" />
            <div className="ds-trayHeader">
              <div className="ds-trayTitleWrap">
                <h2 className="ds-trayTitle">이전 기록</h2>
                <span className="ds-traySub">누르면 되돌려요</span>
              </div>
              <button
                type="button"
                className="ds-trayCloseBtn"
                onClick={closeHistory}
                disabled={saving}
                aria-label="닫기"
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="ds-trayBody">
              {historyLoading ? (
                <div className="ds-trayEmpty">불러오는 중이에요...</div>
              ) : historyItems.length === 0 ? (
                <div className="ds-trayEmpty">이전 기록이 아직 없어요.</div>
              ) : (
                <div className="ds-historyList">
                  {historyItems.map((rev) => (
                    <button
                      key={rev.id}
                      type="button"
                      className="ds-revItem"
                      disabled={saving}
                      onClick={() => {
                        closeHistory();
                        void performPut(rev.text, false, true);
                      }}
                    >
                      <div className="ds-revTop">
                        <span>{rev.editedBy.name} · {formatLastEditedTime(rev.editedAt, date)}</span>
                        <span className="ds-revRestore">되돌리기</span>
                      </div>
                      <div className="ds-revText">{formatStoryReadablePreview(rev.text)}</div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 읽기 모드 사진 뷰어 */}
      {viewerIndex !== null && viewerItems[viewerIndex] && (
        <Suspense fallback={null}>
          <MediaViewer
            items={viewerItems}
            index={viewerIndex}
            user={user}
            onClose={closeViewer}
            onNavigate={setViewerIndex}
            onDelete={handleViewerDelete}
            onLikeToggle={() => {}}
            onFavoriteToggle={() => {}}
            onDateChange={() => {}}
          />
        </Suspense>
      )}
    </div>
  );
}

function UnavailablePhotoIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="3" />
      <path d="m3 3 18 18" />
      <path d="m21 15-3.5-3.5a2 2 0 0 0-2.6-.2" />
    </svg>
  );
}
