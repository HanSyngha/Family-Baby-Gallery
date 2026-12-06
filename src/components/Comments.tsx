import { useState, useEffect, useCallback, useRef } from 'react';
import { api, type Comment as CommentType, type User } from '../api';
import { showToast } from './ui/Toast';
import styles from './Comments.module.css';

interface Props {
  mediaId: number;
  user: User;
  onCountChange?: (count: number) => void;
}

/**
 * 키보드가 올라오면 입력창을 화면 안으로 끌어온다.
 * viewport의 interactive-widget=resizes-content로 레이아웃 뷰포트가 줄어든 *뒤*에
 * 스크롤해야 실제 보이는 자리로 간다 — 키보드 애니메이션이 대략 250ms라 조금 기다린다.
 */
function revealOnFocus(e: { currentTarget: HTMLElement }) {
  const el = e.currentTarget;
  setTimeout(() => el.scrollIntoView({ block: 'nearest' }), 300);
}

// 사진을 띄워 둔 동안 다른 사람이 단 댓글도 보이도록 다시 불러오는 간격
const COMMENT_POLL_MS = 5000;

export default function Comments({ mediaId, user, onCountChange }: Props) {
  const [comments, setComments] = useState<CommentType[]>([]);
  const [loadedMediaId, setLoadedMediaId] = useState<number | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');
  const [replyTo, setReplyTo] = useState<number | null>(null);
  const [replyText, setReplyText] = useState('');
  const [editId, setEditId] = useState<number | null>(null);
  const [editText, setEditText] = useState('');

  // 내가 댓글을 달거나 고치면 올린다 — 그 전에 출발한 다시 불러오기 응답이 내 변경을 덮지 않게
  const localEdits = useRef(0);
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;
  const lastReportedRef = useRef<{ mediaId: number; count: number } | null>(null);
  const loadedMediaIdRef = useRef<number | null>(null);
  loadedMediaIdRef.current = loadedMediaId;

  const fetchComments = useCallback(() => {
    const seen = localEdits.current;
    return api.getComments(mediaId)
      .then(c => {
        if (seen !== localEdits.current) return;
        setComments(prev => (JSON.stringify(prev) === JSON.stringify(c) ? prev : c));
        setLoadedMediaId(mediaId);
        setLoadError(false);
      })
      .catch(() => {
        if (loadedMediaIdRef.current !== mediaId) {
          setLoadError(true);
        }
      });
  }, [mediaId]);

  useEffect(() => {
    let alive = true;
    setComments([]);
    setLoadedMediaId(null);
    setLoadError(false);
    setReplyTo(null);
    setEditId(null);
    lastReportedRef.current = null;
    // 열린 동안 COMMENT_POLL_MS마다 다시 불러온다. 화면이 가려져 있으면 쉬고, 다시 보이면 바로 불러온다.
    const load = () => {
      if (document.visibilityState !== 'visible') return;
      const seen = localEdits.current;
      api.getComments(mediaId)
        .then(c => {
          if (!alive || seen !== localEdits.current) return;
          setComments(prev => (JSON.stringify(prev) === JSON.stringify(c) ? prev : c));
          setLoadedMediaId(mediaId);
          setLoadError(false);
        })
        .catch(() => {
          if (alive && loadedMediaIdRef.current !== mediaId) {
            setLoadError(true);
          }
        });
    };
    load();
    const timer = setInterval(load, COMMENT_POLL_MS);
    document.addEventListener('visibilitychange', load);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [mediaId]);

  useEffect(() => {
    if (loadedMediaId !== mediaId) return;
    const prev = lastReportedRef.current;
    if (prev && prev.mediaId === mediaId && prev.count === comments.length) return;
    lastReportedRef.current = { mediaId, count: comments.length };
    onCountChangeRef.current?.(comments.length);
  }, [mediaId, loadedMediaId, comments.length]);

  const submit = useCallback(async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      const c = await api.addComment(mediaId, text.trim());
      localEdits.current++;
      setComments(prev => [...prev, c]);
      setLoadedMediaId(mediaId);
      setLoadError(false);
      setText('');
    } catch {
      showToast('댓글을 등록하지 못했어요');
    } finally {
      setBusy(false);
    }
  }, [mediaId, text, busy]);

  const submitReply = useCallback(async (topId: number) => {
    if (!replyText.trim() || busy) return;
    setBusy(true);
    try {
      const c = await api.addComment(mediaId, replyText.trim(), topId);
      localEdits.current++;
      setComments(prev => [...prev, c]);
      setLoadedMediaId(mediaId);
      setLoadError(false);
      setReplyText('');
      setReplyTo(null);
    } catch {
      showToast('답글을 등록하지 못했어요');
    } finally {
      setBusy(false);
    }
  }, [mediaId, replyText, busy]);

  const saveEdit = useCallback(async (id: number) => {
    if (!editText.trim() || busy) return;
    setBusy(true);
    try {
      const updated = await api.editComment(id, editText.trim());
      localEdits.current++;
      setComments(prev => prev.map(c => (c.id === id ? updated : c)));
      setEditId(null);
      setEditText('');
    } catch {
      showToast('댓글을 수정하지 못했어요');
    } finally {
      setBusy(false);
    }
  }, [editText, busy]);

  const remove = useCallback(async (id: number) => {
    if (busy || !confirm('댓글을 삭제할까요?')) return;
    setBusy(true);
    try {
      await api.deleteComment(id);
      localEdits.current++;
      setComments(prev => prev.filter(c => c.id !== id && c.parentId !== id));
    } catch {
      showToast('댓글을 삭제하지 못했어요');
    } finally {
      setBusy(false);
    }
  }, [busy]);

  const tops = comments.filter(c => !c.parentId);
  const repliesOf = (id: number) => comments.filter(c => c.parentId === id);
  const fmt = (s: string) => s.slice(2, 10).replace(/-/g, '.');

  const renderComment = (c: CommentType, topId: number, isReply: boolean) => {
    const canEdit = c.userId === user.id || user.role === 'master';
    const editing = editId === c.id;
    return (
      <div key={c.id} className={isReply ? styles.reply : styles.commentBody}>
        <div className={styles.commentHeader}>
          <span className={styles.commentName}>{c.name}</span>
          <span className={styles.commentTime}>
            {fmt(c.createdAt)}{c.editedAt ? ' · 수정됨' : ''}
          </span>
        </div>
        {editing ? (
          <div className={styles.editRow}>
            <input
              className={styles.input}
              value={editText}
              autoFocus
              onChange={e => setEditText(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveEdit(c.id); } }}
            />
            <button className={styles.sendBtn} onClick={() => saveEdit(c.id)} disabled={!editText.trim()}>저장</button>
            <button className={styles.ghostBtn} onClick={() => { setEditId(null); setEditText(''); }}>취소</button>
          </div>
        ) : (
          <>
            <div className={styles.commentText}>{c.content}</div>
            <div className={styles.actionsRow}>
              <button
                className={styles.actionLink}
                onClick={() => { setReplyTo(replyTo === topId ? null : topId); setReplyText(''); }}
              >답글</button>
              {canEdit && (
                <button className={styles.actionLink} onClick={() => { setEditId(c.id); setEditText(c.content); }}>수정</button>
              )}
              {canEdit && (
                <button className={`${styles.actionLink} ${styles.danger}`} onClick={() => remove(c.id)}>삭제</button>
              )}
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <div className={styles.comments}>
      <div className={styles.label}>댓글 ({comments.length})</div>
      <div className={styles.list}>
        {loadError && tops.length === 0 ? (
          <div className={styles.empty}>
            <div>댓글을 불러오지 못했어요</div>
            <button type="button" className="app-loadmore-btn" style={{ marginTop: 8 }} onClick={() => { setLoadError(false); fetchComments(); }}>
              다시 시도
            </button>
          </div>
        ) : tops.length === 0 && (
          <div className={styles.empty}>첫 댓글을 남겨보세요</div>
        )}
        {tops.map(top => {
          const replies = repliesOf(top.id);
          return (
            <div key={top.id} className={styles.thread}>
              {renderComment(top, top.id, false)}
              {replies.length > 0 && (
                <div className={styles.replies}>
                  {replies.map(r => renderComment(r, top.id, true))}
                </div>
              )}
              {replyTo === top.id && (
                <div className={styles.replyInputWrap}>
                  <input
                    className={styles.input}
                    value={replyText}
                    autoFocus
                    placeholder={`${top.name}님에게 답글...`}
                    onFocus={revealOnFocus}
                    onChange={e => setReplyText(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitReply(top.id); } }}
                  />
                  <button className={styles.sendBtn} onClick={() => submitReply(top.id)} disabled={!replyText.trim()}>답글</button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className={styles.inputWrap}>
        <input
          className={styles.input}
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } }}
          placeholder="댓글 입력..."
          onFocus={revealOnFocus}
        />
        <button className={styles.sendBtn} onClick={submit} disabled={!text.trim()}>전송</button>
      </div>
    </div>
  );
}
