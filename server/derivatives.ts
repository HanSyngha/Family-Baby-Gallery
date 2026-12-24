import sharp from 'sharp';
import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs';

const execFileAsync = promisify(execFile);
const FF_OPTS = { maxBuffer: 32 * 1024 * 1024 };
const DATA_DIR = path.resolve('data');
const DERIV_DIR = path.join(DATA_DIR, 'derivatives');
// 같은 NAS에 마운트된 다른 앱의 파생본 폴더. 파일 이름 규칙이 같아서 거기 있으면 다시 만들지 않는다.
// 읽기만 한다. 환경변수가 없으면 건너뛴다.
const SHARED_DERIV_DIRS = [process.env.FAMILY_DATA_DIR, process.env.PEANUT_DATA_DIR]
  .filter((d): d is string => !!d)
  .map(d => path.join(path.resolve(d), 'derivatives'))
  .filter(d => d !== DERIV_DIR);

export const DERIVATIVE_WIDTHS = [640, 1280, 2048] as const;
export type DerivativeWidth = (typeof DERIVATIVE_WIDTHS)[number];

export function parseDerivativeWidth(raw: unknown): DerivativeWidth | null {
  const n = typeof raw === 'string' ? parseInt(raw, 10) : typeof raw === 'number' ? raw : NaN;
  return (DERIVATIVE_WIDTHS as readonly number[]).includes(n) ? (n as DerivativeWidth) : null;
}

// 같은 파일을 동시에 여러 번 요청해도 한 번만 생성한다 (갤러리 스크롤 시 다발 요청).
const inFlight = new Map<string, Promise<string | null>>();

// 갤러리 한 화면이면 파생본 요청이 수십 개가 동시에 들어온다.
// DS720+(Celeron)에서 4000px JPEG 리사이즈를 40개 동시에 돌리면 서버가 먹통이 되므로
// 실제 인코딩은 2개씩만 흘려보낸다. 캐시 적중은 이 게이트를 타지 않는다.
// 대기는 뷰어 폭(1280·2048)이 그리드 폭(640)보다 먼저, 같은 줄 안에서는 온 순서대로.
const MAX_CONCURRENT = 2;
let running = 0;
const waitingViewer: (() => void)[] = [];
const waitingGrid: (() => void)[] = [];

function acquire(width: DerivativeWidth): Promise<void> {
  if (running < MAX_CONCURRENT) {
    running++;
    return Promise.resolve();
  }
  const queue = width > 640 ? waitingViewer : waitingGrid;
  return new Promise(resolve => queue.push(() => { running++; resolve(); }));
}

function release(): void {
  running--;
  (waitingViewer.shift() ?? waitingGrid.shift())?.();
}

function derivPath(filename: string, width: number): string {
  return path.join(DERIV_DIR, `${filename}.${width}.webp`);
}

/** 이미 만들어진 파생본: 우리 것 → 다른 앱 것(읽기만) 순으로 찾는다. */
function findDerivative(filename: string, width: number): string | null {
  const own = derivPath(filename, width);
  if (fs.existsSync(own)) return own;
  for (const dir of SHARED_DERIV_DIRS) {
    const shared = path.join(dir, path.basename(own));
    if (fs.existsSync(shared)) return shared;
  }
  return null;
}

// 원본이 깨졌거나 못 여는 형식이라 실패한 `파일:폭`은 하루 동안 다시 변환하지 않는다.
// 디스크·메모리 부족 같은 일시적 오류는 기억하지 않고, 원본이 바뀌면(크기·수정 시각) 바로 다시 시도한다.
const BROKEN_TTL_MS = 24 * 60 * 60 * 1000;
const BROKEN_MAX = 2000;
const brokenSources = new Map<string, { until: number; stamp: string }>();
const TRANSIENT_ERROR = /ENOSPC|ENOMEM|EMFILE|ENFILE|EIO|no space left|cannot allocate|out of memory|input\/output error|too many open files/i;
const BROKEN_ERROR = /unsupported image format|corrupt|premature end|bad seek|compression format has not been built|exceeds pixel limit|invalid data found|moov atom not found|does not contain any stream/i;

function sourceStamp(originalPath: string): string {
  const st = fs.statSync(originalPath);
  return `${st.size}:${st.mtimeMs}`;
}

function isKnownBroken(key: string, originalPath: string): boolean {
  const entry = brokenSources.get(key);
  if (!entry) return false;
  if (Date.now() < entry.until && entry.stamp === sourceStamp(originalPath)) return true;
  brokenSources.delete(key);
  return false;
}

function rememberIfBroken(key: string, stamp: string, err: Error & { signal?: string | null }): void {
  if (err.signal) return; // ffmpeg가 중간에 강제로 끝난 것
  const { message } = err;
  if (TRANSIENT_ERROR.test(message) || !BROKEN_ERROR.test(message)) return;
  if (brokenSources.size >= BROKEN_MAX) brokenSources.delete(brokenSources.keys().next().value!);
  brokenSources.set(key, { until: Date.now() + BROKEN_TTL_MS, stamp });
}

/**
 * 원본에서 width px WebP 파생본을 만들어 캐시하고 경로를 돌려준다.
 * - 캐시가 있으면 즉시 반환(재생성 안 함). 다른 앱이 만든 것도 쓴다
 * - 실패하면 null → 호출부가 기존 300px 썸네일로 폴백
 * - 원본은 읽기만 한다. 파생본은 항상 이 앱의 data/derivatives 아래에만 쓴다
 *   (구앱 데이터 디렉터리를 건드리지 않기 위함)
 */
export async function ensureDerivative(
  sourceDataDir: string,
  filename: string,
  type: 'image' | 'video',
  width: DerivativeWidth,
): Promise<string | null> {
  const existing = findDerivative(filename, width);
  if (existing) return existing;
  const out = derivPath(filename, width);

  const key = `${filename}:${width}`;
  const running = inFlight.get(key);
  if (running) return running;

  const originalPath = path.join(sourceDataDir, 'originals', filename);
  if (!fs.existsSync(originalPath) || isKnownBroken(key, originalPath)) return null;

  const job = (async (): Promise<string | null> => {
    const stamp = sourceStamp(originalPath);
    fs.mkdirSync(DERIV_DIR, { recursive: true });
    const tmp = `${out}.${process.pid}.tmp`;
    const tmpFrame = `${tmp}.png`;
    const started = Date.now();
    await acquire(width);
    // 대기하는 동안 다른 요청이 이미 만들었을 수 있다
    const made = findDerivative(filename, width);
    if (made) { release(); inFlight.delete(key); return made; }
    try {
      if (type === 'video') {
        await execFileAsync('ffmpeg', ['-y', '-i', originalPath, '-vframes', '1', '-vf', `scale=${width}:-2`, tmpFrame], FF_OPTS);
        await sharp(tmpFrame).webp({ quality: 82, effort: 4 }).toFile(tmp);
      } else {
        await sharp(originalPath, { failOn: 'none' })
          .rotate()
          .resize(width, width, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 82, effort: 4 })
          .toFile(tmp);
      }
      fs.renameSync(tmp, out); // 원자적 교체 — 반쯤 쓰인 파일이 서빙되지 않게
      console.log(`[deriv] ${filename} @${width} 생성 ${Date.now() - started}ms`);
      return out;
    } catch (err) {
      console.warn(`[deriv] ${filename} @${width} 실패 → 300px 폴백:`, (err as Error).message);
      rememberIfBroken(key, stamp, err as Error);
      return null;
    } finally {
      release();
      fs.rmSync(tmp, { force: true });
      fs.rmSync(tmpFrame, { force: true });
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, job);
  return job;
}
