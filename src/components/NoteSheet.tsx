import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { api, ApiError, type NoteInfo, type NoteRevision } from '../api';
import { useBackClose } from '../hooks/useBackClose';
import { showToast } from './ui/Toast';
import './NoteSheet.css';

export interface NoteSheetProps {
  open: boolean;
  kind: 'media' | 'day';
  mediaId?: number;
  date?: string;
  initialNote?: NoteInfo | null;
  subtitle?: string;
  audienceHint?: string;
  /** MediaViewer처럼 상위에서 useBackClose를 관리하면 false 전달 (기본 true) */
  manageBackClose?: boolean;
  onClose: () => void;
  onSaved?: (note: NoteInfo) => void;
}

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

function formatShortTimestamp(ts: string | null | undefined): string {
  if (!ts) return '';
  const m = ts.match(/^\d{4}-(\d{2})-(\d{2})[ T](\d{2}:\d{2})/);
  if (!m) return ts.slice(0, 16);
  return `${m[1]}/${m[2]} ${m[3]}`;
}

function formatDaySubtitle(dateStr?: string): string {
  if (!dateStr) return '';
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateStr;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dow = WEEKDAYS[new Date(y, mo - 1, d).getDay()];
  return `${y}년 ${mo}월 ${d}일 (${dow})`;
}

export default function NoteSheet({
  open,
  kind,
  mediaId,
  date,
  initialNote,
  subtitle,
  audienceHint,
  manageBackClose = true,
  onClose,
  onSaved,
}: NoteSheetProps) {
  const navigate = useNavigate();
  const maxLen = kind === 'media' ? 500 : 20000;
  const [text, setText] = useState('');
  const [serverNote, setServerNote] = useState<NoteInfo | null>(null);
  const [baseUpdatedAt, setBaseUpdatedAt] = useState<string | null | undefined>(undefined);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<NoteInfo | null>(null);

  const [showHistory, setShowHistory] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyItems, setHistoryItems] = useState<NoteRevision[]>([]);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const dirtyRef = useRef(false);

  useBackClose(open && manageBackClose, onClose, 'note-sheet');

  // 시트가 열릴 때 초기값 세팅 + 최신 값 조회 + 자동 포커스
  useEffect(() => {
    if (!open) return;

    dirtyRef.current = false;
    setConflict(null);
    setShowHistory(false);
    setHistoryItems([]);
    setSaving(false);

    if (initialNote !== undefined) {
      setText(initialNote?.text ?? '');
      setServerNote(initialNote ?? { text: null });
      setBaseUpdatedAt(initialNote?.updatedAt ?? null);
      setLoaded(true);
    } else {
      setText('');
      setServerNote(null);
      setBaseUpdatedAt(undefined);
      setLoaded(false);
    }

    let cancelled = false;
    const req =
      kind === 'media' && mediaId != null
        ? api.getMediaNote(mediaId)
        : kind === 'day' && date
          ? api.getDayNote(date)
          : null;

    if (req) {
      req
        .then(fresh => {
          if (cancelled) return;
          setServerNote(fresh);
          setLoaded(true);
          if (!dirtyRef.current) {
            setText(fresh.text ?? '');
            setBaseUpdatedAt(fresh.updatedAt ?? null);
          }
        })
        .catch(() => {
          if (cancelled) return;
          setLoaded(true);
        });
    } else {
      setLoaded(true);
    }

    const focusTimer = window.setTimeout(() => {
      const el = textareaRef.current;
      if (el && !el.disabled) {
        el.focus();
        const len = el.value.length;
        try { el.setSelectionRange(len, len); } catch {}
      }
    }, 60);

    return () => {
      cancelled = true;
      window.clearTimeout(focusTimer);
    };
  }, [open, kind, mediaId, date]);

  // Esc 키로 닫기
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, saving, onClose]);

  const loadHistory = async () => {
    if (kind === 'media' && mediaId == null) return;
    if (kind === 'day' && !date) return;
    setHistoryLoading(true);
    try {
      const res =
        kind === 'media'
          ? await api.getNoteHistory({ kind: 'media', id: mediaId! })
          : await api.getNoteHistory({ kind: 'day', date: date! });
      setHistoryItems(res.items || []);
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : '이전 기록을 불러오지 못했어요', 'error');
    } finally {
      setHistoryLoading(false);
    }
  };

  const toggleHistory = () => {
    const next = !showHistory;
    setShowHistory(next);
    if (next) void loadHistory();
  };

  const performSave = async (rawValue: string, forceOverwrite: boolean, isRestore = false) => {
    if (saving || serverNote?.unavailable) return;
    if (kind === 'media' && mediaId == null) return;
    if (kind === 'day' && !date) return;

    const cleaned = rawValue.trim();
    if (cleaned.length > maxLen) {
      showToast(`${maxLen}자 이내로 입력해 주세요`, 'error');
      return;
    }

    const prevNote: NoteInfo = serverNote ?? { text: null };
    const optimistic: NoteInfo = cleaned
      ? {
          text: cleaned,
          updatedBy: prevNote.updatedBy ?? null,
          updatedAt: prevNote.updatedAt ?? null,
        }
      : { text: null };

    setSaving(true);
    setConflict(null);
    // 낙관적 반영
    onSaved?.(optimistic);

    try {
      const base = forceOverwrite ? undefined : baseUpdatedAt;
      const saved =
        kind === 'media'
          ? await api.saveMediaNote(mediaId!, cleaned, base)
          : await api.saveDayNote(date!, cleaned, base);

      setServerNote(saved);
      setBaseUpdatedAt(saved.updatedAt ?? null);
      setText(saved.text ?? '');
      dirtyRef.current = false;
      onSaved?.(saved);
      if (isRestore) {
        showToast('이전 기록으로 되돌렸어요', 'info');
      }
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const current: NoteInfo = err.data?.current ?? { text: null };
        setConflict(current);
        setServerNote(current);
        onSaved?.(current);
        if (isRestore) {
          setText(cleaned);
          dirtyRef.current = true;
          setShowHistory(false);
        }
      } else {
        onSaved?.(prevNote);
        showToast(err instanceof ApiError ? err.message : '저장에 실패했어요. 다시 시도해 주세요', 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleUsePartnerNote = () => {
    if (!conflict) return;
    setText(conflict.text ?? '');
    setServerNote(conflict);
    setBaseUpdatedAt(conflict.updatedAt ?? null);
    setConflict(null);
    dirtyRef.current = false;
    onSaved?.(conflict);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handleOverwriteMine = () => {
    void performSave(text, true, false);
  };

  if (!open || typeof document === 'undefined') return null;

  const unavailable = !!serverNote?.unavailable;
  const remaining = maxLen - text.length;
  const displaySubtitle = subtitle || (kind === 'day' ? formatDaySubtitle(date) : '');
  const hasLastEdit = !!(serverNote?.text && serverNote.updatedBy && serverNote.updatedAt);
  const willDelete = !!(serverNote?.text && text.trim() === '');

  return createPortal(
    <div
      className="ns-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={kind === 'media' ? '한 줄 기록 편집' : '하루 이야기 편집'}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
      onTouchMove={(e) => {
        if (e.target === e.currentTarget) e.stopPropagation();
      }}
      onWheel={(e) => e.stopPropagation()}
    >
      <div className="ns-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="ns-handle" aria-hidden="true" />

        <div className="ns-header">
          <div className="ns-titleWrap">
            <h2 className="ns-title">
              <span className="ns-titleIcon" aria-hidden="true">✎</span>
              {kind === 'media' ? '한 줄 기록' : '하루 이야기'}
            </h2>
            {displaySubtitle && <span className="ns-subtitle">{displaySubtitle}</span>}
          </div>
          <button
            type="button"
            className="ns-closeBtn"
            onClick={onClose}
            disabled={saving}
            aria-label="닫기"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        {kind === 'day' && date && (
          <button
            type="button"
            className="ns-fullscreenBtn"
            disabled={saving}
            onClick={() => {
              navigate(`/story/${date}`);
              onClose();
            }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="15 3 21 3 21 9" />
              <polyline points="9 21 3 21 3 15" />
              <line x1="21" y1="3" x2="14" y2="10" />
              <line x1="3" y1="21" x2="10" y2="14" />
            </svg>
            <span>전체화면으로 쓰기</span>
          </button>
        )}

        {conflict && (
          <div className="ns-conflict" role="alert">
            <div className="ns-conflictHead">
              <span>
                {conflict.updatedBy?.name
                  ? `${conflict.updatedBy.name}님이 방금 고쳤어요`
                  : '다른 분이 방금 고쳤어요'}
              </span>
              {conflict.updatedAt && (
                <span className="ns-conflictTime">{formatShortTimestamp(conflict.updatedAt)}</span>
              )}
            </div>
            <div className={`ns-conflictText ${conflict.text ? '' : 'ns-conflictEmpty'}`}>
              {conflict.text || '(기록을 비웠어요)'}
            </div>
            <div className="ns-conflictActions">
              <button
                type="button"
                className="ns-conflictBtn"
                onClick={handleUsePartnerNote}
                disabled={saving}
              >
                그 글로 보기
              </button>
              <button
                type="button"
                className="ns-conflictBtn ns-conflictBtnPrimary"
                onClick={handleOverwriteMine}
                disabled={saving}
              >
                내 글로 덮어쓰기
              </button>
            </div>
          </div>
        )}

        {unavailable ? (
          <div className="ns-unavailable">
            이 사진은 원본 연결 정보가 없어 기록을 남길 수 없어요.
          </div>
        ) : (
          <>
            <textarea
              ref={textareaRef}
              className={`ns-textarea ${kind === 'day' ? 'ns-textareaDay' : ''}`}
              value={text}
              onChange={(e) => {
                dirtyRef.current = true;
                setText(e.target.value);
              }}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void performSave(text, false, false);
                }
              }}
              maxLength={maxLen}
              rows={kind === 'media' ? 4 : 6}
              placeholder={
                kind === 'media'
                  ? '이 사진의 이야기 한 줄'
                  : '오늘 하루의 이야기를 남겨 보세요'
              }
              disabled={saving}
            />

            {kind === 'media' && audienceHint && (
              <p className="ns-audienceHint">{audienceHint}</p>
            )}

            <div className="ns-metaRow">
              {willDelete ? (
                <span className="ns-clearHint">비워 두고 저장하면 기록이 지워져요</span>
              ) : hasLastEdit ? (
                <span className="ns-lastEdit">
                  마지막: {serverNote!.updatedBy!.name} · {formatShortTimestamp(serverNote!.updatedAt)}
                </span>
              ) : (
                <span className="ns-lastEdit" />
              )}
              <span className={`ns-remaining ${remaining <= 40 ? 'ns-remainingLow' : ''}`}>
                {remaining}자 남음
              </span>
            </div>

            <div className="ns-actions">
              <button
                type="button"
                className={`ns-historyBtn ${showHistory ? 'ns-historyBtnActive' : ''}`}
                onClick={toggleHistory}
                disabled={saving}
              >
                이전 기록
              </button>
              <button
                type="button"
                className="ns-saveBtn"
                onClick={() => void performSave(text, false, false)}
                disabled={saving || !loaded}
              >
                {saving ? '저장하는 중...' : '저장'}
              </button>
            </div>
          </>
        )}

        {showHistory && (
          <div className="ns-historyPanel">
            <div className="ns-historyHeader">
              <span>이전 기록 (누르면 되돌려요)</span>
            </div>
            {historyLoading ? (
              <div className="ns-historyEmpty">불러오는 중이에요...</div>
            ) : historyItems.length === 0 ? (
              <div className="ns-historyEmpty">이전 기록이 아직 없어요.</div>
            ) : (
              <div className="ns-historyList">
                {historyItems.map((rev) => (
                  <button
                    key={rev.id}
                    type="button"
                    className="ns-revItem"
                    disabled={saving}
                    onClick={() => void performSave(rev.text, false, true)}
                  >
                    <div className="ns-revTop">
                      <span>{rev.editedBy.name} · {formatShortTimestamp(rev.editedAt)}</span>
                      <span className="ns-revRestore">되돌리기</span>
                    </div>
                    <div className="ns-revText">{rev.text}</div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
