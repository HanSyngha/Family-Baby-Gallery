import { useCallback, useEffect, useRef, useState } from 'react';
import type HlsType from 'hls.js';
import { api, ApiError, type WorldcupPerson, type WorldcupRankItem, type WorldcupState, type WorldcupVideo } from '../api';
import { useBackClose } from '../hooks/useBackClose';
import { guardFastSeek } from '../lib/hlsFastSeek';
import { loadHls } from '../lib/viewerPreload';
import styles from './WorldcupModal.module.css';

interface Props {
  userId: number;
  initialData: WorldcupState;
  onUpdate: (next: WorldcupState) => void;
  onClose: () => void;
}

/** 대진 진행 상태. 라운드의 참가자(round)와 지금까지 이긴 것(won). 되돌리기를 위해 고른 기록을 통째로 둔다. */
interface Game {
  order: number[];
  /** 고른 쪽 0|1을 순서대로 — 이것만 있으면 어느 시점이든 다시 만들 수 있다 */
  picks: (0 | 1)[];
}

const BIRTH_UTC = Date.UTC(2026, 1, 19);
function dayLabel(createdAt: string): string {
  const [y, m, d] = createdAt.slice(0, 10).split('-').map(Number);
  const day = Math.floor((Date.UTC(y, m - 1, d) - BIRTH_UTC) / 86400000) + 1;
  return `${m}월 ${d}일${day >= 1 ? ` · 설이 ${day}일` : ''}`;
}

function shuffle(ids: number[]): number[] {
  const a = [...ids];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function play({ order, picks }: Game) {
  let round = order;
  let won: number[] = [];
  let semiLosers: number[] = [];
  let second: number | null = null;
  for (const side of picks) {
    const pair = [round[won.length * 2], round[won.length * 2 + 1]];
    const loser = pair[1 - side];
    if (round.length === 4) semiLosers = [...semiLosers, loser];
    if (round.length === 2) second = loser;
    won = [...won, pair[side]];
    if (won.length * 2 === round.length) { round = won; won = []; }
  }
  const at = won.length * 2;
  return {
    size: round.length,
    match: won.length + 1,
    matches: round.length / 2,
    pair: round.length > 1 ? [round[at], round[at + 1]] : null,
    next: round.length > 1 && at + 2 < round.length ? [round[at + 2], round[at + 3]] : [],
    result: round.length === 1 && second !== null ? { first: round[0], second, thirds: semiLosers } : null,
  };
}

/** 새 화면이 뜬 뒤 이만큼은 누름을 받지 않는다 — 반응이 없는 줄 알고 한 번 더 누른 것이 다음 판을 고르지 않게 */
const SETTLE_MS = 700;
/** 저장 확인 화면은 되돌릴 수 없는 일이라 더 길게 */
const CONFIRM_SETTLE_MS = 1500;

const roundName = (n: number) => (n === 2 ? '결승' : n === 4 ? '준결승' : `${n}강`);

function loadGame(key: string, ids: number[]): Game {
  try {
    const g = JSON.parse(localStorage.getItem(key) || '') as Game;
    const pool = new Set(ids);
    if (g.order.length === ids.length && new Set(g.order).size === ids.length && g.order.every(id => pool.has(id))
      && g.picks.length < ids.length && g.picks.every(p => p === 0 || p === 1)) return g;
  } catch { /* 저장된 것이 없거나 후보가 바뀜 → 새로 시작 */ }
  return { order: shuffle(ids), picks: [] };
}

/** 소리 없이 반복 재생하는 영상 한 칸 */
function LoopVideo({ video, muted, controls }: { video: WorldcupVideo; muted: boolean; controls?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let hls: HlsType | null = null;
    let stopGuard: (() => void) | undefined;
    let cancelled = false;
    let retried = false;
    setFailed(false);
    setLoading(true);
    // 자동 재생이 막힌 기기(아이폰 저전력 모드)는 기다려도 시작되지 않으니 '불러오는 중'을 내린다
    const blocked = (e: unknown) => { if (!cancelled && (e as Error)?.name === 'NotAllowedError') setLoading(false); };
    const start = () => { if (!cancelled) el.play().catch(() => { el.muted = true; el.play().catch(blocked); }); };
    const src = api.hlsUrl(video.id);
    const native = () => {
      el.src = src;
      el.onerror = () => { if (!cancelled) setFailed(true); };
      start();
    };
    void loadHls().then(Hls => {
      if (cancelled) return;
      if (!Hls.isSupported()) { native(); return; }
      hls = new Hls({ enableWorker: true, lowLatencyMode: false, maxBufferLength: 4 });
      hls.loadSource(src);
      hls.attachMedia(el);
      hls.on(Hls.Events.MANIFEST_PARSED, start);
      stopGuard = guardFastSeek(Hls, hls, el);
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (cancelled || !data.fatal) return;
        if (retried) { setFailed(true); return; }
        retried = true;
        void api.refreshMediaSession().then(() => { if (!cancelled) hls?.loadSource(src); });
      });
    }).catch(() => { if (!cancelled) native(); });
    return () => {
      cancelled = true;
      stopGuard?.();
      hls?.destroy();
      el.onerror = null;
      el.removeAttribute('src');
      el.load();
    };
  }, [video.id, attempt]);

  useEffect(() => { if (ref.current) ref.current.muted = muted; }, [muted]);

  return (
    <>
      <video ref={ref} className={styles.video} poster={api.thumbUrl(video.id, video.filename, 640)}
        muted={muted} loop playsInline controls={controls}
        onPlaying={() => setLoading(false)} onWaiting={() => setLoading(true)} />
      {loading && !failed && <span className={styles.loading}>영상 불러오는 중…</span>}
      {failed && (
        <button type="button" className={styles.retry} onClick={e => { e.stopPropagation(); setAttempt(n => n + 1); }}>
          영상이 안 나와요 · 다시 시도
        </button>
      )}
    </>
  );
}

const MEDAL = { 1: '1등', 2: '2등', 3: '공동 3등' } as const;

export default function WorldcupModal({ userId, initialData, onUpdate, onClose }: Props) {
  const storeKey = `worldcup2026:${userId}`;
  const [data, setData] = useState(initialData);
  const candidates = data.candidates ?? [];
  const [game, setGame] = useState<Game>(() => loadGame(storeKey, candidates.map(c => c.id)));
  const [started, setStarted] = useState(false);
  const [soundOn, setSoundOn] = useState<number | null>(null);
  const [chosen, setChosen] = useState<0 | 1 | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [tab, setTab] = useState<'rank' | 'people'>('rank');
  const [watching, setWatching] = useState<WorldcupVideo | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const savingRef = useRef(false);
  const readyAt = useRef(0);

  useBackClose(true, onClose, 'worldcup');
  useBackClose(watching !== null, () => setWatching(null), 'worldcup-video');
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (watching) setWatching(null); else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [watching, onClose]);

  const byId = new Map(candidates.map(c => [c.id, c]));
  const state = play(game);
  const result = state.result;

  // 새 대결(또는 저장 확인 화면)이 뜨면 잠깐 누름을 받지 않는다
  const screenKey = result ? 'result' : state.pair?.join();
  useEffect(() => { readyAt.current = Date.now() + (screenKey === 'result' ? CONFIRM_SETTLE_MS : SETTLE_MS); }, [screenKey, started]);
  const settled = () => Date.now() >= readyAt.current;

  // 고른 것은 바로 이 기기에 적어 둔다 — 중간에 닫아도 이어서 한다
  useEffect(() => {
    if (data.done) return;
    try { localStorage.setItem(storeKey, JSON.stringify(game)); } catch { /* 저장 못 해도 진행은 된다 */ }
  }, [game, data.done, storeKey]);

  const submit = useCallback(async (r: NonNullable<typeof result>) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError('');
    try {
      const next = await api.submitWorldcup(r);
      try { localStorage.removeItem(storeKey); } catch { /* 무시 */ }
      setData(d => ({ ...next, candidates: d.candidates }));
      onUpdate(next);
    } catch (e) {
      setSaveError(!(e instanceof ApiError) ? '인터넷이 잠깐 끊겼어요.'
        : e.status >= 400 && e.status < 500 ? e.message : '잠시 문제가 생겼어요. 조금 뒤에 다시 눌러 주세요.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [onUpdate, storeKey]);

  const pick = (side: 0 | 1) => {
    if (chosen !== null || !state.pair || !settled()) return;
    setChosen(side);
    // 결승을 골라도 바로 저장하지 않는다 — 확인 화면에서 '이대로 저장하기'를 눌러야 저장된다
    timer.current = setTimeout(() => {
      setGame({ ...game, picks: [...game.picks, side] });
      setChosen(null);
      setSoundOn(null);
    }, 420);
  };

  const undo = () => {
    if (chosen !== null) return;
    setSoundOn(null);
    setSaveError('');
    setGame(g => ({ ...g, picks: g.picks.slice(0, -1) }));
  };

  // 다음 대결의 첫 화면을 미리 받아 둔다
  const nextKey = state.next.join();
  useEffect(() => {
    if (!started || !nextKey) return;
    for (const id of nextKey.split(',').map(Number)) {
      const v = byId.get(id);
      if (v) new Image().src = api.thumbUrl(v.id, v.filename, 640);
    }
  }, [started, nextKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const closeButton = (
    <button type="button" className={styles.closeX} onClick={onClose} aria-label="닫기">
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5L5 19" /></svg>
    </button>
  );

  const card = (v: WorldcupVideo | null | undefined, label: string, key: string | number) => v && (
    <button type="button" key={key} className={styles.podiumCard} onClick={() => setWatching(v)}>
      <img src={api.thumbUrl(v.id, v.filename, 640)} alt="" />
      <strong>{label}</strong>
      <span>{dayLabel(v.createdAt)}</span>
    </button>
  );

  let body;
  if (data.done) {
    const items: WorldcupRankItem[] = data.ranking?.items ?? [];
    const people: WorldcupPerson[] | undefined = data.ranking?.people;
    const mine = data.ranking?.mine;
    const count = data.ranking?.count;
    body = (
      <div className={styles.scroll}>
        {mine && (
          <section className={styles.mine}>
            <h3>내가 뽑은 영상</h3>
            <div className={styles.podium}>
              {card(mine.first, '1등', 'f')}
              {card(mine.second, '2등', 's')}
              {mine.thirds.map((t, k) => card(t, '공동 3등', k))}
            </div>
          </section>
        )}
        {count !== undefined && <p className={styles.count}>가족 {count}명이 뽑은 순위예요</p>}
        {people && (
          <div className={styles.tabs} role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'rank'} onClick={() => setTab('rank')}>전체 순위</button>
            <button type="button" role="tab" aria-selected={tab === 'people'} onClick={() => setTab('people')}>사람별 ({people.length})</button>
          </div>
        )}
        {tab === 'people' && people ? people.map((p, i) => (
          <section key={i} className={styles.person}>
            <h3>{p.name}</h3>
            <div className={styles.podium}>
              {card(p.first, '1등', 'f')}
              {card(p.second, '2등', 's')}
              {p.thirds.map((t, k) => card(t, '공동 3등', k))}
            </div>
          </section>
        )) : (
          <ol className={styles.rankList}>
            {items.map(it => {
              const tied = items.filter(o => o.rank === it.rank).length > 1;
              return (
                <li key={it.id}>
                  <button type="button" className={styles.rankRow} data-top={it.rank <= 3 || undefined} onClick={() => setWatching(it)}>
                    <b className={styles.rankNo}>{tied && <small>공동</small>}{it.rank}위</b>
                    <img src={api.thumbUrl(it.id, it.filename, 640)} alt="" loading="lazy" />
                    <span className={styles.rankInfo}>
                      <span>{dayLabel(it.createdAt)}</span>
                      {it.points !== undefined && <em>{it.points}점</em>}
                      {it.voters && <span className={styles.voters}>{it.voters.map((v, k) => <i key={k} data-place={v.place}>{v.name} {MEDAL[v.place]}</i>)}</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    );
  } else if (result) {
    // 결승까지 고른 뒤의 확인 화면(우승 장면). 저장하지 못한 채 닫았다 다시 열어도 여기로 온다
    const winner = byId.get(result.first);
    const failed = !!saveError && !saving;
    body = (
      <div className={styles.confirm}>
        <div className={styles.confirmHead}>
          <div className={styles.trophy} aria-hidden="true">🏆</div>
          <h3>{failed ? '아직 저장하지 못했어요' : '내가 뽑은 1등이에요!'}</h3>
        </div>
        <div className={styles.winner}>
          {winner && <LoopVideo video={winner} muted />}
          {winner && <span className={styles.date}>{dayLabel(winner.createdAt)}</span>}
        </div>
        <div className={styles.confirmActions}>
          <p>{failed ? saveError : <>이대로 저장할까요?<br />저장한 뒤에는 <b>바꿀 수 없어요.</b></>}</p>
          <button type="button" className={styles.primary} disabled={saving} onClick={() => { if (settled()) void submit(result); }}>
            {saving ? '저장하고 있어요…' : failed ? '다시 저장하기' : '이대로 저장하기'}
          </button>
          <button type="button" className={styles.secondary} disabled={saving} onClick={() => { if (settled()) { setStarted(true); undo(); } }}>방금 고른 것 되돌리기</button>
        </div>
      </div>
    );
  } else if (!started || !state.pair) {
    body = (
      <>
        <div className={styles.center}>
          <div className={styles.trophy} aria-hidden="true">🏆</div>
          {game.picks.length > 0 ? (
            <>
              <h3>이어서 하시겠어요?</h3>
              <p>지난번에 <b>{game.picks.length}번</b> 고르셨어요.<br />고른 것은 그대로 있어요.</p>
            </>
          ) : (
            <>
              <h3>올해 최고의 설이 영상은?</h3>
              <p>영상 두 개 중 더 좋은 쪽을 눌러 주세요.<br />64개 중에서 1등을 뽑아요. <b>한 사람 한 번</b>이에요.</p>
            </>
          )}
          <ul className={styles.guide}>
            {game.picks.length > 0
              ? <li>이제 <b>{candidates.length - 1 - game.picks.length}번</b>만 더 고르면 돼요.</li>
              : <li>모두 <b>{candidates.length - 1}번</b> 골라요. <b>10분</b>쯤 걸려요.</li>}
            <li>중간에 닫아도 <b>이어서</b> 할 수 있어요.</li>
            <li>영상이 많아요. <b>와이파이</b>에서 하시면 좋아요.</li>
          </ul>
        </div>
        {/* 안내가 길어져도 버튼은 늘 보이게 스크롤 칸 밖에 둔다 */}
        <button type="button" className={styles.primary} autoFocus onClick={() => setStarted(true)}>
          {game.picks.length > 0 ? `이어서 하기 (${roundName(state.size)})` : '시작하기'}
        </button>
        <button type="button" className={styles.secondary} onClick={onClose}>나중에 할게요</button>
      </>
    );
  } else {
    body = (
      <>
        <div className={styles.progress} aria-hidden="true"><span style={{ width: `${(game.picks.length / (candidates.length - 1)) * 100}%` }} /></div>
        <div className={styles.versus}>
          {state.pair.map((id, i) => {
            const v = byId.get(id)!;
            const side = i as 0 | 1;
            return (
              <div key={id} className={styles.side} data-state={chosen === null ? undefined : chosen === side ? 'win' : 'lose'}>
                <LoopVideo video={v} muted={soundOn !== id} />
                <button type="button" className={styles.pickArea} onClick={() => pick(side)} aria-label={`${i === 0 ? '첫째' : '둘째'} 영상 고르기`}>
                  <span className={styles.date}>{dayLabel(v.createdAt)}</span>
                  <span className={styles.pickLabel}>이게 더 좋아요</span>
                </button>
                <button type="button" className={styles.sound} aria-pressed={soundOn === id}
                  onClick={e => {
                    // 누른 그 손짓 안에서 재생까지 건다 — 자동 재생이 막힌 기기에서는 이 버튼이 재생 버튼 노릇을 한다
                    const el = e.currentTarget.parentElement?.querySelector('video');
                    if (el) { el.muted = soundOn === id; el.play().catch(() => {}); }
                    setSoundOn(s => (s === id ? null : id));
                  }}>
                  {soundOn === id ? '소리 끄기' : '소리 듣기'}
                </button>
              </div>
            );
          })}
          <span className={styles.vs} aria-hidden="true">VS</span>
        </div>
        <button type="button" className={styles.secondary} onClick={undo} disabled={game.picks.length === 0}>방금 고른 것 되돌리기</button>
      </>
    );
  }

  return (
    <div className={styles.overlay} role="dialog" aria-modal="true" aria-label="짱짱월드컵">
      <div className={styles.shell}>
        <header className={styles.header}>
          <div>
            <h2>{data.done ? '짱짱월드컵 순위' : '짱짱월드컵'}</h2>
            {!data.done && started && state.pair && <p key={state.size} className={styles.round}>{roundName(state.size)}{state.size > 2 && ` · ${state.match} / ${state.matches}`}</p>}
          </div>
          {closeButton}
        </header>
        {body}
        {data.done && <button type="button" className={styles.primary} onClick={onClose}>앨범으로 가기</button>}
      </div>
      {watching && (
        <div className={styles.watch}>
          <LoopVideo video={watching} muted={false} controls />
          <button type="button" className={styles.closeX} onClick={() => setWatching(null)} aria-label="영상 닫기">✕</button>
        </div>
      )}
    </div>
  );
}
