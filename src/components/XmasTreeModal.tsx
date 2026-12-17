import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { api, type XmasState, type XmasOrnament, ApiError } from '../api';
import { useBackClose } from '../hooks/useBackClose';
import { showToast } from './ui/Toast';
import XmasTree3D, {
  AUTO_SPEED,
  IDLE_BEFORE_AUTO_MS,
  halfWidthAt,
  isWebGLAvailable,
  ornamentAngle,
  wrapAngle,
  type XmasTree3DHandle,
} from './XmasTree3D';
import styles from './XmasTreeModal.module.css';

interface Props {
  initialData: XmasState;
  onUpdate: (next: XmasState) => void;
  onClose: () => void;
  /** 스티커의 '설이 N일' 날짜로 갤러리를 옮긴다(YYYY-MM-DD). */
  onGoToDate?: (date: string) => void;
}

/** 설이가 태어난 날 = 설이 1일 */
const BIRTH_UTC = Date.UTC(2026, 1, 19);
function dateOfDay(day: number): string {
  return new Date(BIRTH_UTC + (day - 1) * 86400000).toISOString().slice(0, 10);
}

function formatPlacedDate(kst: string): string {
  // 'YYYY-MM-DD HH:MM:SS' -> 'M월 D일'
  const m = parseInt(kst.slice(5, 7), 10);
  const d = parseInt(kst.slice(8, 10), 10);
  if (!m || !d) return kst.slice(0, 10);
  return `${m}월 ${d}일`;
}

// ── 2D fallback용 상수 (SVG viewBox "20 4 320 444" 기준) ──
const VB_X = 20, VB_W = 320, VB_Y = 4, VB_H = 444, CX = 180;

function computeInitialRot(initialData: XmasState): number {
  if (initialData.placedToday || initialData.ornaments.length === 0) return 0;
  let best = 0;
  let bestCount = Infinity;
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const c = initialData.ornaments.filter(o => Math.cos(ornamentAngle(o) - a) > 0.6).length;
    if (c < bestCount) {
      bestCount = c;
      best = a;
    }
  }
  return wrapAngle(-best);
}

// 18개의 은은한 전구 위치 (SVG viewBox 0 0 360 460 기준)
const LIGHTS: [number, number, string][] = [
  [180, 96, '#ffe57f'],
  [148, 134, '#ff8a80'],
  [212, 138, '#fff59d'],
  [124, 186, '#ffd54f'],
  [182, 178, '#ffab91'],
  [234, 190, '#ffe57f'],
  [104, 240, '#ff8a80'],
  [158, 234, '#fff59d'],
  [210, 244, '#ffd54f'],
  [258, 248, '#ffab91'],
  [86, 302, '#ffe57f'],
  [142, 296, '#ff8a80'],
  [196, 306, '#fff59d'],
  [252, 298, '#ffd54f'],
  [280, 314, '#ff8a80'],
  [112, 356, '#ffd54f'],
  [184, 360, '#ff8a80'],
  [248, 354, '#ffe57f'],
];

export default function XmasTreeModal({ initialData, onUpdate, onClose, onGoToDate }: Props) {
  const [data, setData] = useState<XmasState>(initialData);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<XmasOrnament | null>(null);
  const [justPlacedId, setJustPlacedId] = useState<number | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const tree3DRef = useRef<XmasTree3DHandle>(null);
  // WebGL이 없거나 실패하면 2D SVG 화면으로 fallback
  const [use3D, setUse3D] = useState<boolean>(() => isWebGLAvailable());
  // 오늘 고를 수 있는 스티커 중 지금 고른 것, 끌어 옮기는 중인 스티커(손가락 위치)
  const [pickedFile, setPickedFile] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ file: string; x: number; y: number } | null>(null);
  const dragStart = useRef<{ file: string; x: number; y: number; moved: boolean } | null>(null);

  // 처음 열 때: 오늘 아직 안 달았으면 가장 빈 쪽이 앞으로 오게
  const initialRot = useMemo(() => computeInitialRot(initialData), []); // eslint-disable-line react-hooks/exhaustive-deps

  // 2D fallback 전용 회전 상태
  const rotRef = useRef(initialRot);
  const [rot, setRot] = useState(initialRot);
  const lastTouchRef = useRef(0); // 마지막으로 사람이 만진 시각 → 잠시 자동 회전 멈춤
  const spinRef = useRef<{ x: number; startRot: number; moved: boolean; id: number } | null>(null);
  const spunRef = useRef(false); // 방금 돌렸으면 그 손떼기를 '누름'으로 치지 않는다
  const tweenRef = useRef<{ from: number; to: number; start: number } | null>(null);

  // 2D fallback 전용 rAF 루프 (3D 모드에서는 XmasTree3D가 자체 rAF 실행)
  useEffect(() => {
    if (use3D) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    let raf = 0;
    let prev = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - prev) / 1000);
      prev = now;
      const tw = tweenRef.current;
      if (tw) {
        const t = Math.min(1, (now - tw.start) / 600);
        const e = 1 - Math.pow(1 - t, 3);
        rotRef.current = tw.from + (tw.to - tw.from) * e;
        if (t >= 1) tweenRef.current = null;
        setRot(rotRef.current);
      } else if (!reduce && !spinRef.current && !dragStart.current && Date.now() - lastTouchRef.current > IDLE_BEFORE_AUTO_MS) {
        rotRef.current = wrapAngle(rotRef.current + AUTO_SPEED * dt);
        setRot(rotRef.current);
      }
      raf = requestAnimationFrame(tick);
    };
    const start = () => {
      if (raf !== 0) return;
      prev = performance.now();
      raf = requestAnimationFrame(tick);
    };
    const stop = () => {
      if (raf !== 0) { cancelAnimationFrame(raf); raf = 0; }
    };
    const onVisibility = () => { if (document.hidden) stop(); else start(); };
    document.addEventListener('visibilitychange', onVisibility);
    if (!document.hidden) start();
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [use3D]);

  const turnBy = (delta: number) => {
    if (use3D) {
      tree3DRef.current?.turnBy(delta);
      return;
    }
    lastTouchRef.current = Date.now();
    tweenRef.current = { from: rotRef.current, to: rotRef.current + delta, start: performance.now() };
  };

  // 트리를 옆으로 밀어 돌리기 (8px 넘게 움직이면 돌리기, 아니면 '누름')
  const onStageDown = (e: React.PointerEvent<HTMLDivElement>) => {
    lastTouchRef.current = Date.now();
    tweenRef.current = null;
    spunRef.current = false;
    spinRef.current = { x: e.clientX, startRot: rotRef.current, moved: false, id: e.pointerId };
  };
  const onStageMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = spinRef.current;
    if (!s || s.id !== e.pointerId) return;
    const dx = e.clientX - s.x;
    if (!s.moved && Math.abs(dx) < 8) return;
    if (!s.moved) {
      s.moved = true;
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    }
    const w = stageRef.current?.getBoundingClientRect().width || 300;
    rotRef.current = s.startRot + (dx / (w * 0.42));
    setRot(rotRef.current);
    lastTouchRef.current = Date.now();
  };
  const onStageUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = spinRef.current;
    spinRef.current = null;
    lastTouchRef.current = Date.now();
    if (s?.moved) { spunRef.current = true; return; }
    if (s && picked && !(e.target as HTMLElement).closest('button')) void placeAt(picked.file, e.clientX, e.clientY);
  };

  useBackClose(true, onClose, 'xmas-tree');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (selected) setSelected(null);
        else onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, selected]);

  // 모달이 열려 있는 동안 바디 스크롤 잠금
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const fresh = await api.getXmas();
      setData(fresh);
      onUpdate(fresh);
    } catch {
      // ignore
    }
  }, [onUpdate]);

  const placedViews = use3D ? [] : data.ornaments.map(o => {
    const th = ornamentAngle(o) + rot;
    const svgY = VB_Y + o.y * VB_H;
    const svgX = CX + halfWidthAt(svgY) * Math.sin(th);
    return { o, left: (svgX - VB_X) / VB_W, top: o.y, z: Math.cos(th) };
  }).sort((a, b) => a.z - b.z);

  const choices = data.todayChoices?.length ? data.todayChoices : (data.todaySticker ? [data.todaySticker] : []);
  const picked = choices.find(c => c.file === pickedFile) ?? choices[0] ?? null;
  const canPlace = !data.placedToday && !!picked && !busy;

  // 스티커를 끌어다 트리에 놓기(짧게 누르기만 하면 '고르기')
  const onChoiceDown = (file: string) => (e: React.PointerEvent<HTMLButtonElement>) => {
    if (busy) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStart.current = { file, x: e.clientX, y: e.clientY, moved: false };
    setPickedFile(file);
  };
  const onChoiceMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const s = dragStart.current;
    if (!s) return;
    if (!s.moved && Math.hypot(e.clientX - s.x, e.clientY - s.y) < 8) return;
    s.moved = true;
    setDrag({ file: s.file, x: e.clientX, y: e.clientY });
  };
  const onChoiceUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const s = dragStart.current;
    dragStart.current = null;
    setDrag(null);
    if (!s || !s.moved) return;
    const rect = stageRef.current?.getBoundingClientRect();
    if (rect && e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) {
      if (use3D) {
        const hit = tree3DRef.current?.hitTestFoliage(e.clientX, e.clientY);
        if (hit) void placeOrnament(s.file, hit.x, hit.y, hit.angle);
      } else {
        void placeAt(s.file, e.clientX, e.clientY);
      }
    }
  };
  const onChoiceCancel = () => { dragStart.current = null; setDrag(null); };

  const placeOrnament = async (file: string, x: number, y: number, angle: number) => {
    if (data.placedToday || busy) return;
    if (use3D) tree3DRef.current?.holdAutoRotate(2500);
    else lastTouchRef.current = Date.now() + 2500; // 단 자리를 잠깐 보여 준다

    setBusy(true);
    try {
      const created = await api.addXmasOrnament(file, x, y, angle);
      const next: XmasState = {
        ...data,
        ornaments: [...data.ornaments, created],
        placedToday: true,
        todayOrnamentId: created.id,
        todaySticker: null,
        todayChoices: [],
      };
      setData(next);
      onUpdate(next);
      setJustPlacedId(created.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        showToast('오늘은 이미 트리에 달았어요. 내일 또 달 수 있어요!', 'info');
        await refresh();
      } else {
        showToast('달지 못했어요. 다시 한 번 눌러 주세요.');
      }
    } finally {
      setBusy(false);
    }
  };

  const placeAt = async (file: string, clientX: number, clientY: number) => {
    if (data.placedToday || busy || !stageRef.current) return;
    const rect = stageRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const rawX = (clientX - rect.left) / rect.width;
    const rawY = (clientY - rect.top) / rect.height;
    const x = Math.min(0.92, Math.max(0.08, rawX));
    const y = Math.min(0.88, Math.max(0.10, rawY));
    // 지금 돌아간 트리에서 누른 자리 → 트리 둘레 각도
    const svgX = VB_X + x * VB_W;
    const hw = halfWidthAt(VB_Y + y * VB_H);
    const front = Math.asin(Math.max(-1, Math.min(1, (svgX - CX) / hw)));
    const angle = wrapAngle(front - rotRef.current);
    await placeOrnament(file, x, y, angle);
  };

  const handleDelete = async (id: number) => {
    if (busy) return;
    setBusy(true);
    try {
      await api.deleteXmasOrnament(id);
      setSelected(null);
      setJustPlacedId(null);
      await refresh();
      showToast('스티커를 떼었어요.', 'info');
    } catch {
      showToast('지우지 못했어요. 잠시 후 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.overlay} role="dialog" aria-modal="true" aria-label="설이 크리스마스 트리 꾸미기">
      {drag && (
        <img
          src={api.xmasStickerUrl(drag.file)}
          alt=""
          className={styles.dragGhost}
          style={{ left: drag.x, top: drag.y }}
        />
      )}
      <div className={styles.snow} aria-hidden="true" />

      <div className={styles.shell}>
        {/* 상단 바: 제목 + 큰 X 닫기 버튼 */}
        <header className={styles.header}>
          <div className={styles.titleBlock}>
            <h1 className={styles.title}>설이 트리 꾸미기</h1>
            <p className={styles.subtitle}>
              {data.ornaments.length > 0
                ? `지금까지 설이 ${data.ornaments.length}개가 달렸어요`
                : '가족이 함께 꾸미는 설이 크리스마스 트리'}
            </p>
          </div>
          <button
            type="button"
            className={styles.closeX}
            onClick={onClose}
            aria-label="닫기"
            title="닫기"
          >
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </header>

        {/* 본문: 안내 카드 + 트리 */}
        <div className={styles.body}>
          <section className={styles.sidePanel}>
            {!data.placedToday && picked ? (
              <div className={styles.choiceCard}>
                <p className={styles.todayPrompt}>설이를 하나 골라 트리로 끌어다 놓으세요</p>
                <div className={styles.choiceRow} role="radiogroup" aria-label="오늘 달 설이 스티커 고르기">
                  {choices.map(c => (
                    <button
                      key={c.file}
                      type="button"
                      role="radio"
                      aria-checked={picked.file === c.file}
                      aria-label={`설이 ${c.day}일 스티커`}
                      className={`${styles.choiceBtn} ${picked.file === c.file ? styles.choiceBtnOn : ''} ${drag?.file === c.file ? styles.choiceBtnDragging : ''}`}
                      onPointerDown={onChoiceDown(c.file)}
                      onPointerMove={onChoiceMove}
                      onPointerUp={onChoiceUp}
                      onPointerCancel={onChoiceCancel}
                    >
                      <img src={api.xmasStickerUrl(c.file)} alt="" className={styles.choiceImg} draggable={false} />
                      <span className={styles.choiceDay}>{c.day}일</span>
                    </button>
                  ))}
                </div>
                <p className={styles.choiceHint}>끌기 어려우면 고른 뒤 트리에서 자리를 눌러도 돼요</p>
              </div>
            ) : (
              <div className={styles.doneCard}>
                <p className={styles.doneTitle}>오늘 설이를 트리에 달았어요!</p>
                <p className={styles.doneSub}>내일 또 달 수 있어요</p>
                {data.todayOrnamentId !== null && (
                  <button
                    type="button"
                    className={styles.undoBtn}
                    disabled={busy}
                    onClick={() => handleDelete(data.todayOrnamentId!)}
                  >
                    되돌리기 (다시 달기)
                  </button>
                )}
              </div>
            )}
          </section>

          {/* 트리 캔버스 */}
          <section className={styles.treeSection}>
            <div
              ref={stageRef}
              className={`${styles.treeStage} ${canPlace ? styles.treeStageReady : ''}`}
              onPointerDown={use3D ? undefined : onStageDown}
              onPointerMove={use3D ? undefined : onStageMove}
              onPointerUp={use3D ? undefined : onStageUp}
              onPointerCancel={use3D ? undefined : () => { spinRef.current = null; }}
              role={canPlace ? 'button' : undefined}
              aria-label={canPlace ? '트리에서 스티커를 달 자리를 눌러 주세요' : '설이 크리스마스 트리'}
            >
              {use3D ? (
                <XmasTree3D
                  ref={tree3DRef}
                  ornaments={data.ornaments}
                  justPlacedId={justPlacedId}
                  initialRot={initialRot}
                  canPlace={canPlace}
                  isDraggingSticker={!!drag}
                  onSelectOrnament={setSelected}
                  onPlaceAt={(x, y, angle) => {
                    if (picked) void placeOrnament(picked.file, x, y, angle);
                  }}
                  onFallback={() => setUse3D(false)}
                />
              ) : (
                <>
                  {/* 2D fallback: 직접 그린 SVG 트리 */}
                  <svg
                    className={styles.treeSvg}
                    viewBox="20 4 320 444"
                    preserveAspectRatio="xMidYMid meet"
                    aria-hidden="true"
                  >
                    <defs>
                      <linearGradient id="xmasTier1" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#2f855a" />
                        <stop offset="100%" stopColor="#1e5c3e" />
                      </linearGradient>
                      <linearGradient id="xmasTier2" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#297a52" />
                        <stop offset="100%" stopColor="#184e34" />
                      </linearGradient>
                      <linearGradient id="xmasTier3" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#226c48" />
                        <stop offset="100%" stopColor="#13422b" />
                      </linearGradient>
                      <linearGradient id="xmasStar" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#fff3b0" />
                        <stop offset="100%" stopColor="#f5b700" />
                      </linearGradient>
                      <radialGradient id="xmasStarGlow" cx="50%" cy="50%" r="50%">
                        <stop offset="0%" stopColor="#ffe57f" stopOpacity="0.55" />
                        <stop offset="100%" stopColor="#ffe57f" stopOpacity="0" />
                      </radialGradient>
                    </defs>

                    {/* 눈 덮인 바닥 */}
                    <ellipse cx="180" cy="436" rx="156" ry="20" fill="rgba(255,255,255,0.16)" />

                    {/* 나무 기둥 */}
                    <rect x="154" y="376" width="52" height="58" rx="8" fill="#6b3e26" />
                    <rect x="160" y="376" width="14" height="58" rx="4" fill="#7d4a2e" opacity="0.5" />

                    {/* 트리 4단 잎 */}
                    <path d="M180 248 L36 392 Q180 412 324 392 Z" fill="url(#xmasTier3)" />
                    <path d="M180 182 L58 324 Q180 344 302 324 Z" fill="url(#xmasTier2)" />
                    <path d="M180 116 L84 252 Q180 270 276 252 Z" fill="url(#xmasTier1)" />
                    <path d="M180 56 L112 178 Q180 194 248 178 Z" fill="url(#xmasTier1)" />

                    {/* 금빛 가랜드 */}
                    <path d="M126 154 Q180 182 234 156" fill="none" stroke="#f7d060" strokeWidth="3.5" strokeLinecap="round" opacity="0.6" />
                    <path d="M96 228 Q180 264 264 230" fill="none" stroke="#f7d060" strokeWidth="3.5" strokeLinecap="round" opacity="0.6" />
                    <path d="M72 302 Q180 344 288 304" fill="none" stroke="#f7d060" strokeWidth="3.5" strokeLinecap="round" opacity="0.6" />
                    <path d="M52 372 Q180 408 308 372" fill="none" stroke="#f7d060" strokeWidth="3.5" strokeLinecap="round" opacity="0.55" />

                    {/* 반짝이는 전구 */}
                    {LIGHTS.map(([cx, cy, color], idx) => (
                      <g key={idx}>
                        <circle cx={cx} cy={cy} r="7" fill={color} opacity="0.22" />
                        <circle cx={cx} cy={cy} r="3.4" fill={color} />
                      </g>
                    ))}

                    {/* 꼭대기 별 */}
                    <circle cx="180" cy="40" r="34" fill="url(#xmasStarGlow)" />
                    <polygon
                      points="180,14 187.5,31.5 206.5,33 192,45.5 196.5,64 180,54 163.5,64 168,45.5 153.5,33 172.5,31.5"
                      fill="url(#xmasStar)"
                      stroke="#fff8dc"
                      strokeWidth="1.5"
                      strokeLinejoin="round"
                    />
                  </svg>

                  {/* 달린 스티커 장식들 — 트리 둘레에서 돌아간다. 뒤쪽은 잎에 가려 흐리게 */}
                  {placedViews.map(({ o, left, top, z }) => {
                    const front = z > 0;
                    const scale = 0.62 + 0.38 * Math.max(0, z);
                    const showTag = z > 0.72 || justPlacedId === o.id;
                    return (
                      <button
                        key={o.id}
                        type="button"
                        className={`${styles.ornament} ${front ? '' : styles.ornamentBack} ${justPlacedId === o.id ? styles.ornamentPop : ''}`}
                        style={{
                          left: `${left * 100}%`,
                          top: `${top * 100}%`,
                          transform: `translate(-50%, -50%) scale(${scale.toFixed(3)})`,
                          zIndex: front ? 3 + Math.round(z * 100) : 0,
                          opacity: front ? 0.55 + 0.45 * Math.min(1, z * 2.5) : 0.4,
                        }}
                        tabIndex={front ? 0 : -1}
                        onClick={e => {
                          e.stopPropagation();
                          if (spunRef.current) { spunRef.current = false; return; }
                          if (front) setSelected(o);
                        }}
                        aria-label={`${o.userName}님이 단 설이 ${o.day}일 스티커 보기`}
                      >
                        <img
                          src={api.xmasStickerUrl(o.sticker)}
                          alt={`설이 ${o.day}일`}
                          className={styles.ornamentImg}
                          loading="lazy"
                          decoding="async"
                          draggable={false}
                        />
                        {showTag && (
                          <span className={styles.ornamentTag}>
                            <span className={styles.ornamentName}>{o.userName}</span>
                            {o.day > 0 && <span className={styles.ornamentDay}>설이 {o.day}일</span>}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </>
              )}

              {/* 돌리기 버튼 (끌기 어려운 어르신용) */}
              <button type="button" className={`${styles.turnBtn} ${styles.turnLeft}`} aria-label="트리 왼쪽으로 돌리기"
                onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); turnBy(-Math.PI / 3); }}>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
              </button>
              <button type="button" className={`${styles.turnBtn} ${styles.turnRight}`} aria-label="트리 오른쪽으로 돌리기"
                onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); turnBy(Math.PI / 3); }}>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6" /></svg>
              </button>
              <p className={styles.turnHint}>옆으로 밀면 트리가 돌아가요</p>
            </div>
          </section>
        </div>

        {/* 하단 큰 '앨범으로 가기' 버튼 */}
        <footer className={styles.footer}>
          <button type="button" className={styles.goAlbumBtn} onClick={onClose}>
            앨범으로 가기
          </button>
        </footer>
      </div>

      {/* 스티커 크게 보기 팝업 */}
      {selected && (
        <div
          className={styles.detailBackdrop}
          onClick={() => setSelected(null)}
          role="dialog"
          aria-modal="true"
          aria-label="스티커 자세히 보기"
        >
          <div className={styles.detailCard} onClick={e => e.stopPropagation()}>
            <img
              src={api.xmasStickerUrl(selected.sticker)}
              alt={`설이 ${selected.day}일`}
              className={styles.detailImg}
            />
            {selected.day > 0 && (
              <div className={styles.detailDay}>설이 {selected.day}일</div>
            )}
            <p className={styles.detailMeta}>
              <strong>{selected.userName}</strong>님이 {formatPlacedDate(selected.createdAt)}에 달았어요
            </p>
            <div className={styles.detailActions}>
              {onGoToDate && selected.day > 0 && (
                <button
                  type="button"
                  className={styles.detailGoBtn}
                  onClick={() => onGoToDate(dateOfDay(selected.day))}
                >
                  설이 {selected.day}일 보러 가기
                </button>
              )}
              {selected.canDelete && (
                <button
                  type="button"
                  className={styles.detailDeleteBtn}
                  disabled={busy}
                  onClick={() => handleDelete(selected.id)}
                >
                  트리에서 떼기
                </button>
              )}
              <button
                type="button"
                className={styles.detailCloseBtn}
                onClick={() => setSelected(null)}
              >
                닫기
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
