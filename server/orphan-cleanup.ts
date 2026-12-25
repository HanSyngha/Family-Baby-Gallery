import fs from 'fs';
import path from 'path';
import db from './db.js';
import { getQueueStatus } from './upload-queue.js';

/** DB에도 처리 큐에도 없는 원본(과 그 썸네일·HLS)을 지운다 */
export function cleanupOrphanFiles() {
  const originalsDir = path.resolve('data/originals');
  const thumbsDir = path.resolve('data/thumbnails');
  const hlsDir = path.resolve('data/hls');
  if (!fs.existsSync(originalsDir)) return;

  const dbFiles = new Set(
    (db.prepare('SELECT filename FROM media').all() as { filename: string }[]).map(r => r.filename)
  );

  // DB 등록은 처리 큐가 변환을 끝낸 뒤에 한다 → 대기·처리 중인 원본은 30분이 넘어도 고아가 아니다
  const { current, queue } = getQueueStatus();
  const pendingFiles = new Set(queue.map(q => q.filename));
  if (current) pendingFiles.add(current.filename);

  const now = Date.now();
  const THIRTY_MIN = 30 * 60 * 1000;

  for (const file of fs.readdirSync(originalsDir)) {
    if (dbFiles.has(file) || pendingFiles.has(file)) continue;

    const filePath = path.join(originalsDir, file);
    const stat = fs.statSync(filePath);

    // 30분 이상 된 고아 파일만 삭제 (업로드 처리 중일 수 있으므로)
    if (now - stat.mtimeMs > THIRTY_MIN) {
      fs.unlinkSync(filePath);
      const thumbPath = path.join(thumbsDir, file + '.webp');
      if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath);
      const hlsPath = path.join(hlsDir, file);
      if (fs.existsSync(hlsPath)) fs.rmSync(hlsPath, { recursive: true });
      console.log('Cleaned orphan file:', file);
    }
  }

  // HLS 디렉토리 중 원본도 없고 DB에도 없는 고아 정리
  // (원본이 있으면 아직 처리 중일 수 있으므로 건너뜀)
  if (fs.existsSync(hlsDir)) {
    for (const dir of fs.readdirSync(hlsDir)) {
      if (!dbFiles.has(dir) && !fs.existsSync(path.join(originalsDir, dir))) {
        fs.rmSync(path.join(hlsDir, dir), { recursive: true });
        console.log('Cleaned orphan HLS dir:', dir);
      }
    }
  }
}
