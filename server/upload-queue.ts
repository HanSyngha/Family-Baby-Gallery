import { processImage, processVideo } from './media-processor.js';
import { sendPushToOthers } from './push.js';
import db from './db.js';
import fs from 'fs';
import path from 'path';

const DATA_DIR = path.resolve('data');

/** 처리 실패 = DB 행 없음 → 원본·썸네일·HLS가 고아로 남으므로 정리 (family upload-queue.ts와 같음) */
function cleanupOrphanFiles(filename: string) {
  try {
    const original = path.join(DATA_DIR, 'originals', filename);
    const thumb = path.join(DATA_DIR, 'thumbnails', filename + '.webp');
    const hls = path.join(DATA_DIR, 'hls', filename);
    if (fs.existsSync(original)) fs.unlinkSync(original);
    if (fs.existsSync(thumb)) fs.unlinkSync(thumb);
    if (fs.existsSync(hls)) fs.rmSync(hls, { recursive: true });
  } catch (e) { console.error('[Queue] orphan cleanup failed:', e); }
}

interface QueueItem {
  filename: string;
  originalName: string;
  mimeType: string;
  type: 'image' | 'video';
  size: number;
  uploaderId: number;
  hash: string;
}

interface RecentResult {
  filename: string;
  originalName: string;
  status: 'done' | 'error';
  error?: string;
  elapsed: number;
}

const queue: QueueItem[] = [];
const pendingHashes = new Set<string>();
let processing = false;
let current: { filename: string; originalName: string; startedAt: number } | null = null;
const recentResults: RecentResult[] = [];
const MAX_RECENT = 20;

export const UPLOAD_PUSH_IDLE_MS = 90 * 1000;
export const UPLOAD_PUSH_MAX_WAIT_MS = 5 * 60 * 1000;

interface UploadPushBatch {
  uploaderId: number;
  images: number;
  videos: number;
  firstAt: number;
  idleTimer: ReturnType<typeof setTimeout>;
  maxTimer: ReturnType<typeof setTimeout>;
}

const pendingPushBatches = new Map<number, UploadPushBatch>();

export function formatUploadPushMessage(uploaderName: string, images: number, videos: number): { title: string; body: string } {
  let title: string;
  if (images > 0 && videos > 0) title = '새로운 땅콩땅콩 사진·영상';
  else if (images > 0) title = '새로운 땅콩땅콩 사진';
  else title = '새로운 땅콩땅콩 영상';

  let body: string;
  if (images === 1 && videos === 0) body = `${uploaderName}님이 새 사진을 올렸어요`;
  else if (images === 0 && videos === 1) body = `${uploaderName}님이 새 영상을 올렸어요`;
  else if (images > 1 && videos === 0) body = `${uploaderName}님이 사진 ${images}장을 올렸어요`;
  else if (images === 0 && videos > 1) body = `${uploaderName}님이 영상 ${videos}개를 올렸어요`;
  else body = `${uploaderName}님이 사진 ${images}장 · 영상 ${videos}개를 올렸어요`;

  return { title, body };
}

function flushUploadPush(uploaderId: number, reason: 'idle' | 'max-wait') {
  const batch = pendingPushBatches.get(uploaderId);
  if (!batch) return;
  pendingPushBatches.delete(uploaderId);
  clearTimeout(batch.idleTimer);
  clearTimeout(batch.maxTimer);

  try {
    const uploader = db.prepare('SELECT name FROM users WHERE id = ?').get(uploaderId) as { name?: string } | undefined;
    const uploaderName = uploader?.name || '누군가';
    const { title, body } = formatUploadPushMessage(uploaderName, batch.images, batch.videos);
    const tag = `new-media-${uploaderId}`;
    sendPushToOthers(uploaderId, title, body, '/', tag);
    console.log(
      `[Push] 업로드 묶음 발송(${reason}): uploader=${uploaderId}(${uploaderName}) 사진=${batch.images} 영상=${batch.videos} tag=${tag}`,
    );
  } catch (err) {
    console.error(`[Push] 업로드 묶음 발송 실패: uploader=${uploaderId}`, err);
  }
}

function queueUploadPush(uploaderId: number, type: 'image' | 'video') {
  const existing = pendingPushBatches.get(uploaderId);
  if (existing) {
    if (type === 'image') existing.images++;
    else existing.videos++;
    clearTimeout(existing.idleTimer);
    existing.idleTimer = setTimeout(() => flushUploadPush(uploaderId, 'idle'), UPLOAD_PUSH_IDLE_MS);
    existing.idleTimer.unref?.();
    return;
  }

  const idleTimer = setTimeout(() => flushUploadPush(uploaderId, 'idle'), UPLOAD_PUSH_IDLE_MS);
  const maxTimer = setTimeout(() => flushUploadPush(uploaderId, 'max-wait'), UPLOAD_PUSH_MAX_WAIT_MS);
  idleTimer.unref?.();
  maxTimer.unref?.();

  pendingPushBatches.set(uploaderId, {
    uploaderId,
    images: type === 'image' ? 1 : 0,
    videos: type === 'video' ? 1 : 0,
    firstAt: Date.now(),
    idleTimer,
    maxTimer,
  });
  console.log(`[Push] 업로드 묶음 대기 시작: uploader=${uploaderId} (${type})`);
}

export function discardPendingUploadPushes(reason = 'shutdown'): number {
  if (pendingPushBatches.size === 0) return 0;
  const summary: string[] = [];
  for (const batch of pendingPushBatches.values()) {
    clearTimeout(batch.idleTimer);
    clearTimeout(batch.maxTimer);
    summary.push(`uploader=${batch.uploaderId}(사진 ${batch.images}·영상 ${batch.videos})`);
  }
  const count = pendingPushBatches.size;
  pendingPushBatches.clear();
  console.log(`[Push] 서버 종료(${reason})로 대기 중인 업로드 알림 ${count}건 폐기: ${summary.join(', ')}`);
  return count;
}

export function getQueueStatus() {
  return {
    current,
    queue: queue.map(q => ({ filename: q.filename, originalName: q.originalName })),
    recentResults,
  };
}

export function hasPendingHash(hash: string): boolean {
  return pendingHashes.has(hash);
}

export function enqueue(item: QueueItem): boolean {
  // DB 등록은 영상 처리 후에 이뤄진다. 그동안 대기/처리 중인 해시도 중복으로 본다.
  if (pendingHashes.has(item.hash)) return false;
  pendingHashes.add(item.hash);
  queue.push(item);
  console.log(`[Queue] Added: ${item.originalName} (${(item.size / 1024 / 1024).toFixed(1)}MB) | queue size: ${queue.length}`);
  processNext();
  return true;
}

async function processNext() {
  if (processing || queue.length === 0) return;
  processing = true;

  const item = queue.shift()!;
  const start = Date.now();
  current = { filename: item.filename, originalName: item.originalName, startedAt: start };
  console.log(`[Queue] Processing: ${item.originalName} (${item.type})`);

  try {
    const result = item.type === 'image'
      ? await processImage(item.filename)
      : await processVideo(item.filename);

    const elapsedSec = (Date.now() - start) / 1000;
    console.log(`[Queue] Processed: ${item.originalName} in ${elapsedSec.toFixed(1)}s | ${result.width}x${result.height} | takenAt: ${result.takenAt || 'none'}`);

    const nowKst = new Date(Date.now() + 9 * 3600000).toISOString().replace('T', ' ').slice(0, 19);
    db.prepare(`
      INSERT INTO media (uploaderId, filename, originalName, mimeType, type, size, width, height, duration, hash, createdAt, uploadedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      item.uploaderId,
      item.filename,
      item.originalName,
      item.mimeType,
      item.type,
      item.size,
      result.width ?? null,
      result.height ?? null,
      result.duration ?? null,
      item.hash,
      result.takenAt ?? nowKst,
      nowKst,
    );

    console.log(`[Queue] DB inserted: ${item.originalName} | remaining: ${queue.length}`);

    recentResults.push({ filename: item.filename, originalName: item.originalName, status: 'done', elapsed: elapsedSec });
    if (recentResults.length > MAX_RECENT) recentResults.shift();

    queueUploadPush(item.uploaderId, item.type);
  } catch (err) {
    const elapsed = (Date.now() - start) / 1000;
    const errMsg = err instanceof Error ? err.message : String(err);
    recentResults.push({ filename: item.filename, originalName: item.originalName, status: 'error', error: errMsg, elapsed });
    if (recentResults.length > MAX_RECENT) recentResults.shift();
    console.error(`[Queue] FAILED: ${item.originalName}`, err);
    // INSERT 뒤 단계(푸시)에서 throw된 경우엔 행이 있으니 지우지 않는다
    const inserted = db.prepare('SELECT 1 FROM media WHERE filename = ?').get(item.filename);
    if (!inserted) cleanupOrphanFiles(item.filename);
  } finally {
    // 실패한 업로드는 사용자가 다시 시도할 수 있어야 한다.
    pendingHashes.delete(item.hash);
  }

  current = null;
  processing = false;
  processNext();
}
