import { useState, useEffect, useCallback, useRef } from 'react';
import { api, type User } from '../api';
import { useBackClose } from '../hooks/useBackClose';
import { showToast } from '../components/ui/Toast';
import {
  newGame, act, ACTIONS, TOTAL_DAYS, SLOTS, SLOT_LABEL,
  chapterOf, scriptEventOf, currentSlot, gradeOf,
  stageOf, availableCats, availableMethods, normalizeState,
  type GameState, type Category, type Slot,
} from '../game/engine';
import styles from './Game.module.css';

interface Props { user: User; onClose: () => void }
type Tab = 'play' | 'album' | 'rank';

const GAUGES = [
  { key: 'hunger', label: '배고픔', icon: '🍼' },
  { key: 'sleep', label: '졸림', icon: '😴' },
  { key: 'mood', label: '기분', icon: '🙂' },
  { key: 'health', label: '건강', icon: '💚' },
] as const;

export default function Game({ user, onClose }: Props) {
  const [state, setState] = useState<GameState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [tab, setTab] = useState<Tab>('play');
  const [openCat, setOpenCat] = useState<Category | null>(null);
  const [dayMedia, setDayMedia] = useState<any>(null);
  const [dayEnd, setDayEnd] = useState<{ day: number; unlocked: boolean } | null>(null);
  const [rank, setRank] = useState<any>(null);
  const [rankError, setRankError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState<{ kind: 'ok' | 'fail'; text: string; n: number } | null>(null);
  const [teacher, setTeacher] = useState<string | null>(null);
  const flashN = useRef(0);
  const saveTimer = useRef<number | null>(null);
  const prevDay = useRef(1);

  // ── 세이브 불러오기 ────────────────────────────────────────────────────
  const loadSave = useCallback(() => {
    setLoading(true);
    setLoadError(false);
    api.getGameSave()
      .then(r => {
        setLoadError(false);
        if (!r.save) { setState(null); return; }
        const st = normalizeState(r.save.state);   // 구버전 세이브 필드 보정
        // 이어하기로 들어올 때 '하루 끝' 시트가 헛뜨지 않게 기준일을 세이브에 맞춘다.
        // (초기값 1로 두면 D+17 세이브를 열자마자 'D+1 끝'이 떠버린다)
        prevDay.current = st.day;
        setState(st);
      })
      .catch(() => { setLoadError(true); })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    loadSave();
  }, [loadSave]);

  // ── 자동 저장 (턴마다, 디바운스) ───────────────────────────────────────
  const persist = useCallback((s: GameState) => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      api.putGameSave({
        state: s, day: s.day, albumCount: s.album.length, score: s.score,
        bestStreak: s.bestStreak, finished: s.finished,
        grade: s.finished ? gradeOf(s.album) : null,
      }).catch(() => {});
    }, 600);
  }, []);

  // ── 그날의 사진 ────────────────────────────────────────────────────────
  useEffect(() => {
    if (!state) return;
    let alive = true;
    api.getGameDay(state.day).then(d => { if (alive) setDayMedia(d); }).catch(() => {});
    return () => { alive = false; };
  }, [state?.day]);

  // ── 하루가 넘어갔는지 감지 → 결과 시트 ─────────────────────────────────
  useEffect(() => {
    if (!state) return;
    if (state.day !== prevDay.current) {
      const finishedDay = prevDay.current;
      setDayEnd({ day: finishedDay, unlocked: state.album.includes(finishedDay) });
      prevDay.current = state.day;
    }
  }, [state?.day, state?.album.length]);

  const start = useCallback(() => {
    const s = newGame();
    prevDay.current = s.day;
    setState(s); persist(s);
  }, [persist]);

  const doAct = useCallback((cat: Category, method: string) => {
    if (!state || busy) return;
    setBusy(true);
    const s: GameState = JSON.parse(JSON.stringify(state));
    const r = act(s, cat, method);
    s.log = s.log.slice(-4);
    setState(s); persist(s); setOpenCat(null);

    // 성공/실패를 화면 한복판에 크게. 게이지 바만으론 뭐가 일어났는지 모른다.
    const n = ++flashN.current;
    setFlash({ kind: r.ok ? 'ok' : 'fail', text: r.text, n });
    setTimeout(() => setFlash(f => (f && f.n === n ? null : f)), 2000);
    if (r.hint) setTimeout(() => setTeacher(r.hint!), 700);

    setTimeout(() => setBusy(false), 160);
  }, [state, busy, persist]);

  const restart = useCallback(async () => {
    if (!confirm('지금까지 키운 기록이 사라집니다. 처음부터 다시 키울까요?')) return;
    try {
      await api.resetGameSave();
      start();
    } catch {
      showToast('기록을 초기화하지 못했어요');
    }
  }, [start]);

  const loadRank = useCallback(() => {
    setRankError(false);
    api.getGameLeaderboard()
      .then(d => { setRank(d); setRankError(false); })
      .catch(() => { setRankError(true); });
  }, []);

  useEffect(() => {
    if (tab === 'rank') loadRank();
  }, [tab, loadRank]);

  useBackClose(openCat !== null, () => setOpenCat(null), 'game-action');
  useBackClose(teacher !== null, () => setTeacher(null), 'game-teacher');
  useBackClose(dayEnd !== null, () => setDayEnd(null), 'game-day-end');

  // ── 화면 ───────────────────────────────────────────────────────────────
  if (loading) {
    return <div className={styles.overlay}><div className={styles.center}><div className={styles.spinner} /></div></div>;
  }

  if (loadError) {
    return (
      <div className={styles.overlay}>
        <div className={styles.intro}>
          <button className={styles.closeBtn} onClick={onClose} aria-label="닫기">✕</button>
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
            <button type="button" className="app-error-retry" onClick={loadSave}>다시 시도</button>
          </div>
        </div>
      </div>
    );
  }

  if (!state) {
    return (
      <div className={styles.overlay}>
        <div className={styles.intro}>
          <button className={styles.closeBtn} onClick={onClose} aria-label="닫기">✕</button>
          <div className={styles.introIcon}>👶</div>
          <h1 className={styles.introTitle}>설이 키우기</h1>
          <p className={styles.introDesc}>
            설이의 200일을 다시 살아봅니다.<br />
            하루를 무사히 넘기면 <strong>그날 실제로 찍은 사진</strong>이 해금됩니다.
          </p>
          <ul className={styles.introList}>
            <li>설이한테 뭐가 통하는지는 <b>알려주지 않습니다.</b> 직접 찾아야 합니다.</li>
            <li>겨우 알아냈다 싶으면 <b>어느 날 갑자기 안 통합니다.</b></li>
            <li>게이지가 다 멀쩡한데 우는 날도 있습니다. 그럴 땐 그냥 안고 버티세요.</li>
          </ul>
          <button className={styles.primaryBtn} onClick={start}>설이 만나러 가기</button>
        </div>
      </div>
    );
  }

  const ch = chapterOf(state.day);
  const stage = stageOf(state.day);
  const slot = currentSlot(state);
  const ev = scriptEventOf(state.day);
  const slotPhotos: any[] = dayMedia?.slots?.[slot] ?? [];
  const anyPhotos: any[] = dayMedia ? SLOTS.flatMap(sl => dayMedia.slots?.[sl] ?? []) : [];
  const hero = slotPhotos[0] ?? anyPhotos[0] ?? null;

  return (
    <div className={styles.overlay}>
      {/* 헤더 */}
      <header className={styles.header}>
        <button className={styles.closeBtn} onClick={onClose} aria-label="닫기">✕</button>
        <div className={styles.headerMid}>
          <div className={styles.dayLabel}>D+{state.day}<span className={styles.dayTotal}>/{TOTAL_DAYS}</span></div>
          <div className={styles.chapterLabel}>{ch.title} · {SLOT_LABEL[slot]}</div>
        </div>
        <div className={styles.albumCount}>📷 {state.album.length}</div>
      </header>

      <div className={styles.tabs}>
        {([['play', '키우기'], ['album', '앨범'], ['rank', '랭킹']] as const).map(([v, l]) => (
          <button key={v} className={`${styles.tab} ${tab === v ? styles.tabOn : ''}`} onClick={() => setTab(v)}>{l}</button>
        ))}
      </div>

      {tab === 'play' && (
        <div className={styles.body}>
          {/* 게이지 */}
          <div className={styles.gauges}>
            {GAUGES.map(g => {
              const v = Math.round((state.baby as any)[g.key]);
              return (
                <div key={g.key} className={styles.gauge}>
                  <span className={styles.gaugeIcon}>{g.icon}</span>
                  <div className={styles.bar}><div className={styles.barFill} style={{ width: `${v}%`, background: v < 30 ? '#e5484d' : v < 55 ? '#f5a524' : '#30a46c' }} /></div>
                  <span className={styles.gaugeVal}>{v}</span>
                </div>
              );
            })}
          </div>
          <div className={styles.parentRow}>
            <span>부모 체력 <b>{Math.round(state.parent.stamina)}</b></span>
            <span>멘탈 <b>{Math.round(state.parent.mental)}</b></span>
            {state.baby.arousal > 0 && <span className={styles.arousal}>⚡ 과각성 {state.baby.arousal}</span>}
          </div>

          {/* 오늘의 설이 */}
          <div className={styles.stage}>
            {hero ? (
              <img className={styles.heroImg} src={api.thumbUrl(hero.id, hero.filename, 640)} alt="" />
            ) : <div className={styles.heroEmpty}>📷</div>}
            {ev && <div className={styles.eventChip}>{ev.title}</div>}
            {state.cry && <div className={styles.cryOverlay}>
              <div className={styles.cryFace}>😭</div>
              <div className={styles.cryText}>설이가 웁니다</div>
              <div className={styles.crySub}>시도 {state.cry.tries}/5</div>
            </div>}
          </div>

          {/* 연출 로그 */}
          <div className={styles.log}>
            {state.log.slice(-2).map((l, i) => <p key={i} className={i === state.log.slice(-2).length - 1 ? styles.logNow : ''}>{l}</p>)}
          </div>

          {/* 행동 카드 — 이 시기에 부모가 할 수 있는 것만 나온다 */}
          {stage.cats.length < ACTIONS.length && (
            <p className={styles.stageNote}><b>{stage.label}</b> · {stage.note}</p>
          )}
          <div className={styles.deck}>
            {ACTIONS.map(a => {
              const usable = stage.cats.includes(a.id);
              return (
                <button
                  key={a.id}
                  className={`${styles.card} ${usable ? '' : styles.cardLocked}`}
                  onClick={() => usable && setOpenCat(a.id)}
                  disabled={busy || !usable}
                  title={usable ? a.label : `${stage.label}에서는 할 수 없어요`}
                >
                  <span className={styles.cardIcon}>{usable ? a.icon : '🔒'}</span>
                  <span className={styles.cardLabel}>{a.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {tab === 'album' && (
        <div className={styles.body}>
          <p className={styles.albumHead}>{state.album.length} / {TOTAL_DAYS}장 · 등급 {gradeOf(state.album)}</p>
          <div className={styles.albumGrid}>
            {Array.from({ length: TOTAL_DAYS }, (_, i) => i + 1).map(d => (
              <div key={d} className={`${styles.albumCell} ${state.album.includes(d) ? styles.albumOn : ''}`}>{d}</div>
            ))}
          </div>
          <button className={styles.dangerBtn} onClick={restart}>처음부터 다시 키우기</button>
        </div>
      )}

      {tab === 'rank' && (
        <div className={styles.body}>
          {rankError ? (
            <div className="app-error-state" role="alert">
              <p className="app-error-title">랭킹을 불러오지 못했어요</p>
              <button type="button" className="app-error-retry" onClick={loadRank}>다시 시도</button>
            </div>
          ) : !rank ? <div className={styles.spinner} /> : (
            ([['album', '📷 앨범 수집', 'albumCount'], ['score', '⭐ 육아 점수', 'score'], ['streak', '⚡ 최장 무사고', 'bestStreak']] as const)
              .map(([k, title, field]) => (
                <div key={k} className={styles.rankBlock}>
                  <h3 className={styles.rankTitle}>{title}</h3>
                  {(rank[k] ?? []).length === 0 && <p className={styles.rankEmpty}>아직 아무도 없어요</p>}
                  {(rank[k] ?? []).map((r: any, i: number) => (
                    <div key={r.userId} className={`${styles.rankRow} ${r.userId === user.id ? styles.rankMe : ''}`}>
                      <span className={styles.rankNo}>{i + 1}</span>
                      <span className={styles.rankName}>{r.name}</span>
                      <span className={styles.rankVal}>{r[field]}{k === 'album' ? '장' : k === 'streak' ? '일' : ''}</span>
                    </div>
                  ))}
                </div>
              ))
          )}
        </div>
      )}

      {/* 결과 토스트 — 성공 초록 / 실패 빨강 */}
      {flash && (
        <div className={`${styles.flash} ${flash.kind === 'ok' ? styles.flashOk : styles.flashFail}`} key={flash.n}>
          <span className={styles.flashMark}>{flash.kind === 'ok' ? '✓' : '✕'}</span>
          <span className={styles.flashText}>{flash.text}</span>
        </div>
      )}

      {/* 삐용삐용 선생님 */}
      {teacher && (
        <div className={styles.sheetBack} onClick={() => setTeacher(null)}>
          <div className={styles.sheet} onClick={e => e.stopPropagation()}>
            <div className={styles.sheetGrab} />
            <div className={styles.teacherRow}>
              <span className={styles.teacherIcon}>🚨</span>
              <h3 className={styles.sheetTitle}>삐용삐용 선생님의 조언</h3>
            </div>
            <p className={styles.teacherText}>{teacher}</p>
            <button className={styles.primaryBtn} onClick={() => setTeacher(null)}>고마워요</button>
          </div>
        </div>
      )}

      {/* 방법 선택 시트 */}
      {openCat && (
        <div className={styles.sheetBack} onClick={() => setOpenCat(null)}>
          <div className={styles.sheet} onClick={e => e.stopPropagation()}>
            <div className={styles.sheetGrab} />
            <h3 className={styles.sheetTitle}>
              {ACTIONS.find(a => a.id === openCat)!.icon} {ACTIONS.find(a => a.id === openCat)!.label} — 어떻게 할까요?
            </h3>
            <div className={styles.methodGrid}>
              {availableMethods(openCat, state.day).map(m => (
                <button key={m.id} className={styles.methodBtn} onClick={() => doAct(openCat, m.id)}>{m.label}</button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 하루 결과 */}
      {dayEnd && (
        <div className={styles.sheetBack} onClick={() => setDayEnd(null)}>
          <div className={styles.sheet} onClick={e => e.stopPropagation()}>
            <div className={styles.sheetGrab} />
            <h3 className={styles.sheetTitle}>D+{dayEnd.day} 끝</h3>
            {dayEnd.unlocked ? (
              <>
                <p className={styles.resultOk}>무사히 넘겼습니다. 그날의 사진이 해금됐어요.</p>
                <UnlockedPhoto day={dayEnd.day} />
              </>
            ) : (
              <p className={styles.resultBad}>힘든 하루였습니다. 그날 사진은 잠겨 있어요.</p>
            )}
            <button className={styles.primaryBtn} onClick={() => setDayEnd(null)}>다음 날로</button>
          </div>
        </div>
      )}

      {state.finished && !dayEnd && (
        <div className={styles.sheetBack}>
          <div className={styles.sheet}>
            <h3 className={styles.sheetTitle}>🎉 200일을 다 키웠습니다</h3>
            <p className={styles.resultOk}>
              앨범 {state.album.length}/{TOTAL_DAYS}장 · 최종 등급 <b>{gradeOf(state.album)}</b><br />
              최장 무사고 {state.bestStreak}일
            </p>
            <button className={styles.primaryBtn} onClick={() => setTab('album')}>앨범 보기</button>
            <button className={styles.dangerBtn} onClick={restart}>다시 키우기</button>
          </div>
        </div>
      )}
    </div>
  );
}

function UnlockedPhoto({ day }: { day: number }) {
  const [m, setM] = useState<any>(null);
  useEffect(() => {
    api.getGameDay(day).then(d => {
      const all = SLOTS.flatMap((s: Slot) => d.slots?.[s] ?? []);
      setM(all[0] ?? null);
    }).catch(() => {});
  }, [day]);
  if (!m) return null;
  return <img className={styles.unlockImg} src={api.thumbUrl(m.id, m.filename, 640)} alt="" />;
}
