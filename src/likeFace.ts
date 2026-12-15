import { api } from './api';

export interface LikeFaceSpec {
  /** 이 앱의 갤러리 미디어 ID (api.thumbUrl(mediaId, undefined, 1280)으로 불러옴) */
  mediaId: number;
  /** 얼굴 중심 x ÷ 사진 너비 (0~1) */
  cx: number;
  /** 얼굴 중심 y ÷ 사진 높이 (0~1) */
  cy: number;
  /** 얼굴 원 반지름 ÷ 사진 너비 (0~1, 작을수록 얼굴이 크게 확대됨) */
  r: number;
}

export interface LoadedLikeFace {
  face: LikeFaceSpec;
  url: string;
  natW: number;
  natH: number;
}

/**
 * 좋아요 시 하트 대신 잠깐 보여 줄 설이 웃는 얼굴 목록 (relatives 앱 미디어 ID 기준).
 *
 * 이미지 파일은 저장소에 넣지 않고, 로그인 사용자에게 이미 서빙되는 갤러리 사진
 * (`api.thumbUrl(mediaId, undefined, 1280)`)을 원형으로 잘라 보여 준다.
 *
 * 사진 추가·교체·제거 방법:
 * 1. 추가/교체: 아래 LIKE_FACES 배열에 `{ mediaId, cx, cy, r }` 항목을 넣거나 수정한다.
 *    - mediaId: 이 앱 DB의 media.id
 *    - cx: 얼굴 중심 X 좌표 ÷ 사진 원본(1280 파생본) 너비
 *    - cy: 얼굴 중심 Y 좌표 ÷ 사진 원본(1280 파생본) 높이
 *    - r:  얼굴을 여백 없이 감싸는 원의 반지름 ÷ 사진 너비
 * 2. 제거: 해당 줄을 배열에서 지우면 된다.
 * 3. 사진이 삭제되거나 권한이 없어 불러오지 못하면 실행 중에 해당 항목만 자동 제외된다.
 */
export const LIKE_FACES: readonly LikeFaceSpec[] = [
  { mediaId: 4489, cx: 0.4900, cy: 0.4970, r: 0.1200 },
  { mediaId: 4460, cx: 0.2875, cy: 0.5469, r: 0.1125 },
  { mediaId: 4340, cx: 0.4325, cy: 0.2250, r: 0.1250 },
  { mediaId: 4344, cx: 0.7000, cy: 0.4300, r: 0.2100 },
  { mediaId: 4238, cx: 0.5500, cy: 0.3750, r: 0.1350 },
  { mediaId: 4181, cx: 0.4100, cy: 0.4650, r: 0.2200 },
  { mediaId: 4111, cx: 0.4500, cy: 0.4000, r: 0.1500 },
  { mediaId: 3999, cx: 0.4100, cy: 0.3000, r: 0.2900 },
  { mediaId: 3438, cx: 0.3750, cy: 0.4300, r: 0.3300 },
  { mediaId: 3413, cx: 0.4875, cy: 0.4200, r: 0.1500 },
  { mediaId: 4755, cx: 0.4960, cy: 0.3560, r: 0.1180 },
  { mediaId: 4740, cx: 0.5550, cy: 0.5730, r: 0.0980 },
  { mediaId: 4511, cx: 0.4450, cy: 0.2900, r: 0.1450 },
  { mediaId: 4507, cx: 0.5370, cy: 0.3500, r: 0.1050 },
  { mediaId: 4479, cx: 0.3000, cy: 0.5580, r: 0.1200 },
  { mediaId: 4435, cx: 0.3270, cy: 0.1280, r: 0.1550 },
  { mediaId: 4429, cx: 0.6400, cy: 0.2680, r: 0.1500 },
  { mediaId: 4217, cx: 0.0870, cy: 0.3880, r: 0.0750 },
  { mediaId: 4189, cx: 0.4600, cy: 0.3250, r: 0.1500 },
  { mediaId: 4050, cx: 0.4550, cy: 0.4050, r: 0.1310 },
  { mediaId: 4031, cx: 0.3020, cy: 0.2650, r: 0.1800 },
  { mediaId: 4000, cx: 0.4600, cy: 0.1800, r: 0.3650 },
  { mediaId: 3979, cx: 0.3870, cy: 0.3780, r: 0.1850 },
  { mediaId: 3921, cx: 0.5200, cy: 0.2100, r: 0.2400 },
  { mediaId: 3766, cx: 0.5450, cy: 0.1000, r: 0.1020 },
  { mediaId: 3704, cx: 0.6400, cy: 0.3120, r: 0.1850 },
  { mediaId: 3702, cx: 0.4880, cy: 0.2550, r: 0.1650 },
  { mediaId: 3624, cx: 0.5330, cy: 0.2220, r: 0.1720 },
];

const failedIds = new Set<number>();
const loadedMap = new Map<number, LoadedLikeFace>();
let lastShownId: number | null = null;
let nextPreparedId: number | null = null;
let inflightPromise: Promise<LoadedLikeFace | null> | null = null;
let inflightImg: HTMLImageElement | null = null;

function getAliveFaces(): LikeFaceSpec[] {
  return LIKE_FACES.filter(f => !failedIds.has(f.mediaId));
}

function pickCandidate(excludeId: number | null): LikeFaceSpec | null {
  const alive = getAliveFaces();
  if (alive.length === 0) return null;
  const pool = alive.length > 1 && excludeId !== null
    ? alive.filter(f => f.mediaId !== excludeId)
    : alive;
  return pool[Math.floor(Math.random() * pool.length)] ?? null;
}

function loadOne(spec: LikeFaceSpec): Promise<LoadedLikeFace | null> {
  const cached = loadedMap.get(spec.mediaId);
  if (cached && !failedIds.has(spec.mediaId)) {
    return Promise.resolve(cached);
  }
  if (typeof Image === 'undefined') {
    return Promise.resolve(null);
  }
  const url = api.thumbUrl(spec.mediaId, undefined, 1280);
  return new Promise<LoadedLikeFace | null>(resolve => {
    const img = new Image();
    inflightImg = img;
    const cleanup = () => {
      img.onload = null;
      img.onerror = null;
      if (inflightImg === img) inflightImg = null;
    };
    img.onload = () => {
      cleanup();
      if (img.naturalWidth > 0 && img.naturalHeight > 0 && !failedIds.has(spec.mediaId)) {
        const entry: LoadedLikeFace = {
          face: spec,
          url,
          natW: img.naturalWidth,
          natH: img.naturalHeight,
        };
        loadedMap.set(spec.mediaId, entry);
        resolve(entry);
        return;
      }
      failedIds.add(spec.mediaId);
      loadedMap.delete(spec.mediaId);
      resolve(null);
    };
    img.onerror = () => {
      cleanup();
      failedIds.add(spec.mediaId);
      loadedMap.delete(spec.mediaId);
      resolve(null);
    };
    img.src = url;
  });
}

/** 모든 후보가 로드 실패해 기능이 꺼졌는지 여부 */
export function isLikeFaceDisabled(): boolean {
  return getAliveFaces().length === 0;
}

/** 뷰어가 열리거나 한 번 쓴 직후, 다음에 쓸 1장만 미리 불러 둔다. */
export function prepareNextLikeFace(): Promise<LoadedLikeFace | null> {
  const alive = getAliveFaces();
  if (alive.length === 0) {
    nextPreparedId = null;
    return Promise.resolve(null);
  }

  if (nextPreparedId !== null && !failedIds.has(nextPreparedId)) {
    const existing = loadedMap.get(nextPreparedId);
    if (existing && (alive.length <= 1 || nextPreparedId !== lastShownId)) {
      return Promise.resolve(existing);
    }
    if (existing) nextPreparedId = null;
  }

  if (inflightPromise) return inflightPromise;

  const run = async (): Promise<LoadedLikeFace | null> => {
    while (true) {
      const candidate = pickCandidate(lastShownId);
      if (!candidate) {
        nextPreparedId = null;
        return null;
      }
      const loaded = await loadOne(candidate);
      if (loaded && !failedIds.has(loaded.face.mediaId)) {
        nextPreparedId = loaded.face.mediaId;
        return loaded;
      }
    }
  };

  const p = run().finally(() => {
    if (inflightPromise === p) inflightPromise = null;
  });
  inflightPromise = p;
  return p;
}

/**
 * 이미 불러와진 얼굴 중 직전 것과 다른 1장을 즉시 꺼내고, 그다음 1장을 미리 불러 둔다.
 * allowSameFallback=true이면 아직 1장만 로드된 경우 그 1장을 재사용한다(로드된 게 0장이면 null).
 */
export function takeReadyLikeFace(allowSameFallback = false): LoadedLikeFace | null {
  const alive = getAliveFaces();
  if (alive.length === 0) return null;

  if (nextPreparedId !== null && !failedIds.has(nextPreparedId)) {
    const prepared = loadedMap.get(nextPreparedId);
    if (prepared && (alive.length <= 1 || prepared.face.mediaId !== lastShownId)) {
      lastShownId = prepared.face.mediaId;
      nextPreparedId = null;
      void prepareNextLikeFace();
      return prepared;
    }
  }

  const diffLoaded: LoadedLikeFace[] = [];
  for (const spec of alive) {
    const entry = loadedMap.get(spec.mediaId);
    if (entry && (alive.length <= 1 || spec.mediaId !== lastShownId)) {
      diffLoaded.push(entry);
    }
  }
  if (diffLoaded.length > 0) {
    const picked = diffLoaded[Math.floor(Math.random() * diffLoaded.length)];
    lastShownId = picked.face.mediaId;
    if (nextPreparedId === picked.face.mediaId) nextPreparedId = null;
    void prepareNextLikeFace();
    return picked;
  }

  if (allowSameFallback) {
    for (const spec of alive) {
      const entry = loadedMap.get(spec.mediaId);
      if (entry) {
        lastShownId = entry.face.mediaId;
        if (nextPreparedId === entry.face.mediaId) nextPreparedId = null;
        void prepareNextLikeFace();
        return entry;
      }
    }
  }

  void prepareNextLikeFace();
  return null;
}

/**
 * 첫 프리로드 완료 직전에 좋아요를 누른 경우를 위해 짧게 기다렸다가 얼굴을 가져온다.
 * 다 실패했거나 시간 내 로드되지 않으면 null을 돌려 하트 기본 동작으로 넘긴다.
 */
export async function waitLikeFace(maxWaitMs = 450): Promise<LoadedLikeFace | null> {
  const sync = takeReadyLikeFace(false);
  if (sync) return sync;
  if (isLikeFaceDisabled()) return null;

  await Promise.race([
    prepareNextLikeFace(),
    new Promise<null>(resolve => setTimeout(() => resolve(null), maxWaitMs)),
  ]);

  return takeReadyLikeFace(true);
}

/** 렌더링 단계에서 이미지 오류가 난 경우에도 해당 항목을 목록에서 빼고 다음 1장을 준비한다. */
export function markLikeFaceFailed(mediaId: number): void {
  failedIds.add(mediaId);
  loadedMap.delete(mediaId);
  if (nextPreparedId === mediaId) {
    nextPreparedId = null;
  }
  if (getAliveFaces().length > 0) {
    void prepareNextLikeFace();
  }
}

/**
 * 원형 상자(정사각형) 안에서 얼굴이 정확히 중앙·여백 없이 채워지도록 img 배치(%)를 계산한다.
 * 상자 한 변을 S라 하면:
 *   dispW = S / (2r)            -> width  = (50 / r)%
 *   dispH = dispW * natH / natW -> height = width * (natH / natW)
 *   left  = S/2 - cx * dispW    -> left   = (50 - cx * width)%
 *   top   = S/2 - cy * dispH    -> top    = (50 - cy * height)%
 */
export function calcLikeFaceImgStyle(
  face: LikeFaceSpec,
  natW: number,
  natH: number,
): { width: string; height: string; left: string; top: string } {
  const wPct = 50 / face.r;
  const hPct = wPct * (natH / natW);
  const leftPct = 50 - face.cx * wPct;
  const topPct = 50 - face.cy * hPct;
  return {
    width: `${wPct}%`,
    height: `${hPct}%`,
    left: `${leftPct}%`,
    top: `${topPct}%`,
  };
}
