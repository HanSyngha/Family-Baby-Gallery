import { useMemo, useRef, useEffect, useState, useCallback } from 'react';
import { markGalleryReturn } from '../lib/galleryReturn';
import { useNavigate } from 'react-router-dom';
import { api, type MediaItem, type GalleryEvent, type NoteInfo } from '../api';
import { summarizeStory } from '../lib/storyFormat';
import MediaCard from './MediaCard';
import EventModal from './EventModal';
import styles from './MediaGrid.module.css';

interface Props {
  items: MediaItem[];
  onItemClick: (index: number) => void;
  onLoadMore: () => void;
  hasMore: boolean;
  loadMoreError?: boolean;
  onRetryLoadMore?: () => void;
  onLoadNewer?: () => void; // 날짜 점프 후 맨 위 근처에서 더 최근 것 불러오기
  hasNewer?: boolean;
  sort?: string;
  columns?: number;
  selectMode?: boolean;
  selectedIds?: Set<number>;
  onLongPress?: (firstId: number) => void;
  isAdmin?: boolean;
  canNote?: boolean;
  events?: GalleryEvent[];
  onEventsChange?: () => void;
}

function formatDateHeader(dateStr: string): string {
  const [y, m, d] = dateStr.slice(0, 10).split('-');
  return `${y.slice(2)}.${m}.${d}`;
}

function getDateKey(dateStr: string): string {
  return dateStr.slice(0, 10);
}

// 설이 생일(2026-02-19)을 1일차로 계산. 생일 이전이면 null.
const SEOL_BIRTH = new Date('2026-02-19T00:00:00');
function seolDay(dateKey: string): number | null {
  const d = new Date(dateKey + 'T00:00:00');
  if (isNaN(d.getTime())) return null;
  const day = Math.floor((d.getTime() - SEOL_BIRTH.getTime()) / 86400000) + 1;
  return day >= 1 ? day : null;
}

interface DateGroup {
  dateKey: string;
  label: string;
  items: { item: MediaItem; globalIndex: number }[];
}

export default function MediaGrid({ items, onItemClick, onLoadMore, hasMore, loadMoreError, onRetryLoadMore, onLoadNewer, hasNewer, sort, columns, selectMode, selectedIds, onLongPress, isAdmin, canNote, events: externalEvents, onEventsChange }: Props) {
  const navigate = useNavigate();
  const sentinelRef = useRef<HTMLDivElement>(null);
  const topSentinelRef = useRef<HTMLDivElement>(null);

  // 갤러리 이벤트 자막 (부모에서 내려주면 중복 조회하지 않음)
  const [localEvents, setLocalEvents] = useState<GalleryEvent[]>([]);
  const events = externalEvents ?? localEvents;
  const [editDate, setEditDate] = useState<string | null>(null);
  const refetchEvents = useCallback(() => {
    if (onEventsChange) onEventsChange();
    else api.getGalleryEvents().then(setLocalEvents).catch(() => {});
  }, [onEventsChange]);
  useEffect(() => {
    if (externalEvents === undefined) {
      api.getGalleryEvents().then(setLocalEvents).catch(() => {});
    }
  }, [externalEvents]);

  // 관리자 전용: 날짜별 하루 이야기 일괄 조회
  const [dayNotes, setDayNotes] = useState<Record<string, NoteInfo>>({});
  const fetchedNoteDatesRef = useRef<Set<string>>(new Set());

  const eventForDate = useCallback(
    (dateKey: string) => events.find(e => dateKey >= e.startDate && dateKey <= e.endDate) ?? null,
    [events]
  );
  const captionFor = (dateKey: string): { text: string; color: string } | null => {
    const e = eventForDate(dateKey);
    if (!e) return null;
    if (e.startDate === e.endDate) return { text: e.title, color: e.color };
    const day = Math.floor((new Date(dateKey + 'T00:00:00').getTime() - new Date(e.startDate + 'T00:00:00').getTime()) / 86400000) + 1;
    return { text: `${e.title} ${day}일차`, color: e.color };
  };

  const pressTimer = useRef<number | null>(null);
  const cancelPress = () => { if (pressTimer.current) { clearTimeout(pressTimer.current); pressTimer.current = null; } };
  const startPress = (dateKey: string) => { cancelPress(); pressTimer.current = window.setTimeout(() => setEditDate(dateKey), 450); };

  const groups = useMemo(() => {
    const map = new Map<string, DateGroup>();
    items.forEach((item, idx) => {
      const key = getDateKey(item.createdAt);
      if (!map.has(key)) {
        map.set(key, { dateKey: key, label: formatDateHeader(item.createdAt), items: [] });
      }
      map.get(key)!.items.push({ item, globalIndex: idx });
    });
    return Array.from(map.values());
  }, [items]);

  // 화면에 보이는 날짜들의 하루 이야기를 배치 1회로 불러온다
  useEffect(() => {
    if (!canNote || (sort && sort !== 'recent')) return;
    const missing = groups
      .map(g => g.dateKey)
      .filter(d => !fetchedNoteDatesRef.current.has(d));
    if (missing.length === 0) return;
    for (const d of missing) fetchedNoteDatesRef.current.add(d);
    api.getDayNotes(missing)
      .then(res => {
        if (!res?.notes) return;
        setDayNotes(prev => ({ ...prev, ...res.notes }));
      })
      .catch(() => {
        for (const d of missing) fetchedNoteDatesRef.current.delete(d);
      });
  }, [canNote, sort, groups]);

  // 월별 점프용: 같은 월의 첫 그룹에만 month id 부여
  const monthFirstKeys = useMemo(() => {
    const seen = new Set<string>();
    const result = new Map<string, string>();
    for (const g of groups) {
      const month = g.dateKey.slice(0, 7);
      if (!seen.has(month)) {
        seen.add(month);
        result.set(g.dateKey, month);
      }
    }
    return result;
  }, [groups]);

  const loadMoreRef = useRef(onLoadMore);
  loadMoreRef.current = onLoadMore;

  useEffect(() => {
    if (!hasMore || loadMoreError || !sentinelRef.current) return;
    const obs = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) loadMoreRef.current();
    }, { rootMargin: '400px' });
    obs.observe(sentinelRef.current);
    return () => obs.disconnect();
  }, [hasMore, loadMoreError, items.length]);

  const loadNewerRef = useRef(onLoadNewer);
  loadNewerRef.current = onLoadNewer;

  // 위쪽 센티넬: 실제로 스크롤되는 부모를 root로 잡아야 rootMargin이 먹어 맨 위에 닿기 전에 미리 불러온다.
  // overflow:auto여도 높이 제한이 없으면(문서 전체가 스크롤) 센티넬이 늘 '보임'이라 끝없이 불러오므로 건너뛴다 → 없으면 뷰포트.
  useEffect(() => {
    const target = topSentinelRef.current;
    if (!hasNewer || !target) return;
    let root = target.parentElement;
    while (root && !(/(auto|scroll)/.test(getComputedStyle(root).overflowY) && root.scrollHeight > root.clientHeight)) root = root.parentElement;
    const obs = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) loadNewerRef.current?.();
    }, { root, rootMargin: '800px 0px 0px 0px' });
    obs.observe(target);
    return () => obs.disconnect();
  }, [hasNewer, items.length]);

  const gridStyle = columns ? { '--grid-cols': columns } as React.CSSProperties : undefined;

  // srcset이 올바른 해상도를 고르려면 셀이 화면에서 차지하는 실제 너비를 알려줘야 한다.
  // 640px 이상에선 CSS가 !important로 열 수를 고정하므로 그 값을, 그 아래에선 columns를 쓴다.
  const cellSizes = `(min-width:1400px) 20vw, (min-width:1024px) 25vw, (min-width:640px) 33vw, ${Math.round(100 / (columns || 2))}vw`;

  const itemClickRef = useRef(onItemClick);
  itemClickRef.current = onItemClick;
  const stableClick = useCallback((idx: number) => itemClickRef.current(idx), []);
  const renderCard = (item: MediaItem, globalIndex: number, animIndex: number) => (
    <MediaCard
      key={item.id}
      item={item}
      index={animIndex}
      priority={globalIndex < 8}
      clickIndex={globalIndex}
      onClickIndex={stableClick}
      selectMode={selectMode}
      selected={selectedIds?.has(item.id)}
      onLongPressId={onLongPress}
      sizes={cellSizes}
    />
  );

  const loadMoreFooter = loadMoreError ? (
    <div className="app-loadmore-error" role="alert">
      <span>더 불러오지 못했어요</span>
      <button type="button" className="app-loadmore-btn" onClick={onRetryLoadMore ?? onLoadMore}>
        다시 시도
      </button>
    </div>
  ) : hasMore ? (
    <div ref={sentinelRef} className={styles.sentinel} />
  ) : null;

  // 좋아요순/조회순/즐겨찾기: 날짜 그룹 없이 flat 그리드
  if (sort && sort !== 'recent') {
    return (
      <div className={styles.container}>
        <div className={styles.grid} style={gridStyle}>
          {items.map((item, idx) => renderCard(item, idx, idx))}
        </div>
        {loadMoreFooter}
      </div>
    );
  }

  // 최신순: 날짜별 그룹
  return (
    <div className={styles.container}>
      {hasNewer && <div ref={topSentinelRef} className={styles.sentinel} />}
      {groups.map((group) => {
        const monthId = monthFirstKeys.get(group.dateKey);
        const noteSummary = canNote && !selectMode ? summarizeStory(dayNotes[group.dateKey]?.text) : null;
        return (
          <section key={group.dateKey} className={styles.section} id={monthId ? `month-${monthId}` : undefined}>
            <span id={`month-${group.dateKey}`} aria-hidden="true" style={{ display: 'block', height: 0 }} />
            <div
              className={styles.dateHeader}
              onPointerDown={isAdmin ? () => startPress(group.dateKey) : undefined}
              onPointerUp={isAdmin ? cancelPress : undefined}
              onPointerLeave={isAdmin ? cancelPress : undefined}
              onPointerCancel={isAdmin ? cancelPress : undefined}
            >
              <span className={styles.dateLine} />
              <span className={styles.dateLabel}>{group.label}</span>
              {seolDay(group.dateKey) !== null && (
                <span className={styles.dayBadge}>설이 {seolDay(group.dateKey)}일</span>
              )}
              <span className={styles.dateCount}>{group.items.length}장</span>
              <span className={styles.dateLine} />
              {noteSummary && !noteSummary.hasContent && (
                <button
                  type="button"
                  className={styles.dayNoteBtn}
                  onPointerDown={e => e.stopPropagation()}
                  onClick={e => { e.stopPropagation(); markGalleryReturn(group.dateKey); navigate(`/story/${group.dateKey}`); }}
                  title="하루 이야기 남기기"
                  aria-label={`${group.label} 하루 이야기 남기기`}
                >
                  <svg className={styles.dayNoteIcon} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 20h9" />
                    <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                  </svg>
                </button>
              )}
            </div>
            {noteSummary?.hasContent && (
              <div className={styles.dayNoteRow}>
                <button
                  type="button"
                  className={`${styles.dayNoteBtn} ${styles.dayNoteBtnFilled}`}
                  onPointerDown={e => e.stopPropagation()}
                  onClick={e => { e.stopPropagation(); markGalleryReturn(group.dateKey); navigate(`/story/${group.dateKey}`); }}
                  title={noteSummary.preview}
                  aria-label={`${group.label} 하루 이야기 보기`}
                >
                  <svg className={styles.dayNoteIcon} width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 20h9" />
                    <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                  </svg>
                  {noteSummary.heading && <span className={styles.dayNotePreview}>{noteSummary.heading}</span>}
                  {noteSummary.photoCount > 0 && (
                    <span className={styles.dayNotePhotos}>
                      {noteSummary.heading ? `· 사진 ${noteSummary.photoCount}` : `사진 ${noteSummary.photoCount}`}
                    </span>
                  )}
                </button>
              </div>
            )}
            {(() => {
              const cap = captionFor(group.dateKey);
              return cap ? (
                <div className={styles.eventCaption} style={{ color: cap.color, cursor: isAdmin ? 'pointer' : 'default' }} onClick={isAdmin ? () => setEditDate(group.dateKey) : undefined}>
                  {cap.text}
                </div>
              ) : null;
            })()}
            <div className={styles.grid} style={gridStyle}>
              {group.items.map(({ item, globalIndex }, i) => renderCard(item, globalIndex, i))}
            </div>
          </section>
        );
      })}
      {loadMoreFooter}
      {isAdmin && editDate && (
        <EventModal
          date={editDate}
          event={eventForDate(editDate)}
          onSaved={() => { refetchEvents(); setEditDate(null); }}
          onClose={() => setEditDate(null)}
          onApply={async (id) => { await api.applyEventToFamily(id); }}
        />
      )}
    </div>
  );
}
