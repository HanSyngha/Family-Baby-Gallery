import type { FastifyInstance } from 'fastify';
import { authenticate } from '../auth.js';
import { enqueue, getQueueStatus, hasPendingHash } from '../upload-queue.js';
import db, { familyDb } from '../db.js';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { pipeline } from 'stream/promises';
import { v4 as uuidv4 } from 'uuid';
import { ensureDerivative, parseDerivativeWidth } from '../derivatives.js';
import { attachHasNote } from '../notes-access.js';

const DATA_DIR = path.resolve('data');
const CHUNKS_DIR = path.join(DATA_DIR, 'chunks');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_UPLOAD_SIZE = 10 * 1024 * 1024 * 1024; // 10GB

// 올리기 중계(Cloudflare 터널): 싱가포르→한국 직통 길(M1→RETN→LG U+)이 연결 하나당 초당 0.15MB로 묶여 있어(2026-12-09 실측),
// 한국 밖에서 올릴 때는 조각을 Cloudflare 경유 주소로 보낸다. data/upload-relay.json {"chunkBase":"https://…"}이 있을 때만 켜진다
// (파일을 지우거나 "enabled": false로 두면 재시작 없이 꺼진다 — 직통이 정상으로 돌아오면 끌 것. CLAUDE.md '올리기 중계').
function uploadRelayBase(): string | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'upload-relay.json'), 'utf8'));
    return j && j.enabled !== false && typeof j.chunkBase === 'string' && /^https:\/\/[a-z0-9.-]+$/.test(j.chunkBase) ? j.chunkBase : null;
  } catch { return null; }
}
const IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|heic|heif|bmp|tiff?)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|avi|mkv|webm|3gp|m4v)$/i;

function resolveMediaType(mimeType: string | undefined, originalName: string): { type: 'image' | 'video'; mimeType: string } | null {
  if (mimeType?.startsWith('image/')) return { type: 'image', mimeType };
  if (mimeType?.startsWith('video/')) return { type: 'video', mimeType };
  if (IMAGE_EXT_RE.test(originalName)) return { type: 'image', mimeType: 'image/jpeg' };
  if (VIDEO_EXT_RE.test(originalName)) return { type: 'video', mimeType: 'video/mp4' };
  return null;
}

function cleanupStaleChunks() {
  try {
    if (!fs.existsSync(CHUNKS_DIR)) return;
    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    for (const entry of fs.readdirSync(CHUNKS_DIR)) {
      const dir = path.join(CHUNKS_DIR, entry);
      try {
        if (fs.statSync(dir).mtimeMs < cutoff) fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}

async function assembleChunks(chunkDir: string, totalChunks: number, destPath: string): Promise<void> {
  const out = fs.createWriteStream(destPath);
  const fail = new Promise<never>((_, reject) => out.once('error', reject));
  try {
    for (let i = 0; i < totalChunks; i++) {
      const chunkPath = path.join(chunkDir, `chunk-${i}`);
      for await (const buf of fs.createReadStream(chunkPath, { highWaterMark: 256 * 1024 })) {
        if (!out.write(buf)) {
          await Promise.race([new Promise<void>(r => out.once('drain', r)), fail]);
        }
      }
    }
    await Promise.race([new Promise<void>(r => out.end(r)), fail]);
  } catch (err) {
    out.destroy();
    try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch {}
    throw err;
  }
}

function resolveDataDir(source: string | null): string {
  return source === 'family'
    ? (process.env.FAMILY_DATA_DIR || '/app/data-family')
    : DATA_DIR;
}

// 땅콩패밀리에 이미 있는 원본이면 파일을 새로 저장하지 않고, 그 원본을 가리키는 행(source='family')만 만든다.
// 원본은 하나, 공유 범위만 넓힌다 — 가족 앱 copy-to-peanut과 같은 방식.
// 땅콩땅콩은 공유 사다리에서 땅땅&콩콩보다 넓으므로, 가족 앱 개인공간에만 있던 사진이면 공유로 함께 올린다.
//
// 결과: 'shared'(행을 만들었다) / 'upload'(파일을 받아 확인해야 한다) / null(가족 앱에 이 원본이 없다).
// verified = 서버가 받은 바이트로 직접 계산한 해시인가. 클라이언트가 보낸 해시만으로는 가족 앱에서 이미 공유된
// 사진과 올리는 사람 본인의 개인 사진만 다룬다. 다른 사람 개인공간 사진은 파일을 받아 해시가 맞을 때만
// 공유한다(해시값만 알면 남의 개인 사진을 꺼낼 수 있는 경로를 막는다).
function shareFromFamily(hash: string, userId: number, verified: boolean): { result: 'shared' | 'upload'; id: number } | null {
  if (!familyDb || process.env.UPLOAD_ENABLED === 'false') return null;
  try {
    const me = db.prepare('SELECT provider, providerId FROM users WHERE id = ?').get(userId) as { provider: string; providerId: string } | undefined;
    const famUser = me
      ? familyDb.prepare('SELECT id FROM users WHERE provider = ? AND providerId = ?').get(me.provider, me.providerId) as { id: number } | undefined
      : undefined;
    const famUserId = famUser?.id ?? -1;
    // 파일이 가족 앱 볼륨에 있는 행만 (source='peanut'은 원래 이 앱 파일)
    const fam = familyDb.prepare(`
      SELECT id, filename, originalName, mimeType, type, size, width, height, duration, createdAt, visibility, ownerId
      FROM media WHERE hash = ? AND (source IS NULL OR source = 'local')
      ORDER BY CASE WHEN visibility = 'shared' THEN 0 WHEN ownerId = ? THEN 1 ELSE 2 END, id
      LIMIT 1
    `).get(hash, famUserId) as any;
    if (!fam) return null;
    if (!fs.existsSync(path.join(resolveDataDir('family'), 'originals', fam.filename))) return null;

    if (fam.visibility === 'private') {
      if (fam.ownerId !== famUserId && !verified) return { result: 'upload', id: fam.id };
      familyDb.prepare("UPDATE media SET visibility = 'shared', ownerId = NULL WHERE id = ? AND visibility = 'private'").run(fam.id);
    }

    const nowKst = new Date(Date.now() + 9 * 3600000).toISOString().replace('T', ' ').slice(0, 19);
    const r = db.prepare(`
      INSERT INTO media (uploaderId, filename, originalName, mimeType, type, size, width, height, duration, hash, createdAt, uploadedAt, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'family')
    `).run(userId, fam.filename, fam.originalName, fam.mimeType, fam.type, fam.size, fam.width, fam.height, fam.duration, hash, fam.createdAt, nowKst);
    console.log(`[Upload] 가족 앱 원본 공유: family id=${fam.id} (${fam.visibility}) → id=${r.lastInsertRowid} (by user ${userId}, verified=${verified})`);
    return { result: 'shared', id: Number(r.lastInsertRowid) };
  } catch (err) {
    console.error('[Upload] 가족 앱 원본 공유 실패 — 일반 업로드로 진행:', err);
    return null;
  }
}

function parseVideoCursor(cursor?: string): { createdAt: string; id: number | null } | null {
  if (!cursor) return null;
  const [createdAt, id] = cursor.split('|');
  return { createdAt, id: id ? parseInt(id) : null };
}

function makeVideoCursor(row: any): string {
  return `${row.createdAt}|${row.id}`;
}

// 사진·영상 파일은 파일명이 UUID라 내용이 바뀌지 않는다 → 브라우저에 1년 캐시(private: 본인 기기에만).
const MEDIA_CACHE = 'private, max-age=31536000, immutable';

// 재생목록 안의 조각 주소에 재생목록 수정 시각을 붙인다. 조각은 1년 캐시하므로,
// 영상을 다시 변환(retranscode)해 같은 이름의 조각이 바뀌면 주소도 바뀌어야 새 조각을 받는다.
function versionedPlaylist(playlistPath: string): string {
  const v = Math.floor(fs.statSync(playlistPath).mtimeMs).toString(36);
  return fs.readFileSync(playlistPath, 'utf8')
    .replace(/URI="([^"?]+)"/g, `URI="$1?v=${v}"`)
    .split('\n')
    .map(line => { const t = line.trim(); return t && !t.startsWith('#') ? `${t}?v=${v}` : line; })
    .join('\n');
}

export function registerMediaRoutes(app: FastifyInstance) {
  // 미디어 목록 (커서 기반 페이지네이션, sort 지원)
  app.get('/api/media', { preHandler: authenticate }, async (request) => {
    const { cursor, after, limit = '20', sort = 'recent' } = request.query as { cursor?: string; after?: string; limit?: string; sort?: string };
    const lim = Math.min(parseInt(limit), 50);
    const { userId, role } = (request as any).user;

    const baseQuery = `
      SELECT m.*,
        u.name as uploaderName, u.profileImage as uploaderImage,
        (SELECT COUNT(*) FROM likes WHERE mediaId = m.id) as likeCount,
        (SELECT COUNT(*) FROM comments WHERE mediaId = m.id) as commentCount,
        (SELECT COUNT(*) FROM views WHERE mediaId = m.id) as viewCount,
        (SELECT COUNT(*) FROM shares WHERE mediaId = m.id) as shareCount,
        EXISTS(SELECT 1 FROM likes WHERE mediaId = m.id AND userId = ?) as liked,
        EXISTS(SELECT 1 FROM favorites WHERE mediaId = m.id AND userId = ?) as favorited,
        (SELECT json_group_array(json_object('userId', vu.id, 'name', vu.name, 'profileImage', vu.profileImage))
         FROM (SELECT DISTINCT vw.userId FROM views vw WHERE vw.mediaId = m.id) dv JOIN users vu ON vu.id = dv.userId) as viewersJson,
        (SELECT json_group_array(json_object('userId', du.id, 'name', du.name, 'profileImage', du.profileImage))
         FROM downloads dl JOIN users du ON du.id = dl.userId WHERE dl.mediaId = m.id) as downloadersJson
      FROM media m
      JOIN users u ON u.id = m.uploaderId
    `;

    let rows: any[];
    if (sort === 'likes') {
      rows = db.prepare(baseQuery + ' ORDER BY likeCount DESC, m.id DESC').all(userId, userId);
    } else if (sort === 'views') {
      rows = db.prepare(baseQuery + ' ORDER BY (SELECT COUNT(*) FROM views WHERE mediaId = m.id) DESC, m.id DESC').all(userId, userId);
    } else if (sort === 'favorites') {
      rows = db.prepare(baseQuery + ' WHERE EXISTS(SELECT 1 FROM favorites WHERE mediaId = m.id AND userId = ?) ORDER BY m.createdAt DESC').all(userId, userId, userId);
    } else if (after) {
      // 날짜 점프 후 위로 스크롤: 'createdAt|id'보다 최근 것을 가까운 순(오름차순)으로 읽어 최신순으로 뒤집는다.
      const c = parseVideoCursor(after)!;
      rows = (db.prepare(baseQuery + ' WHERE (m.createdAt > ? OR (m.createdAt = ? AND m.id > ?)) ORDER BY m.createdAt ASC, m.id ASC LIMIT ?').all(userId, userId, c.createdAt, c.createdAt, c.id ?? 0, lim) as any[]).reverse();
    } else if (cursor) {
      // 커서는 'createdAt|id' 복합키. id 없는 옛 커서(날짜 점프 등)는 createdAt만으로 비교.
      const c = parseVideoCursor(cursor)!;
      rows = c.id !== null && !Number.isNaN(c.id)
        ? db.prepare(baseQuery + ' WHERE (m.createdAt < ? OR (m.createdAt = ? AND m.id < ?)) ORDER BY m.createdAt DESC, m.id DESC LIMIT ?').all(userId, userId, c.createdAt, c.createdAt, c.id, lim)
        : db.prepare(baseQuery + ' WHERE m.createdAt < ? ORDER BY m.createdAt DESC, m.id DESC LIMIT ?').all(userId, userId, c.createdAt, lim);
    } else {
      rows = db.prepare(baseQuery + ' ORDER BY m.createdAt DESC, m.id DESC LIMIT ?').all(userId, userId, lim);
    }

    const isMaster = role === 'master';
    const items = rows.map(row => {
      const viewers = isMaster && row.viewersJson ? JSON.parse(row.viewersJson).filter((v: any) => v.userId !== null) : [];
      const downloaders = isMaster && row.downloadersJson ? JSON.parse(row.downloadersJson).filter((d: any) => d.userId !== null) : [];
      const { viewersJson, downloadersJson, ...rest } = row;
      return { ...rest, viewCount: row.viewCount || 0, shareCount: row.shareCount || 0, liked: !!row.liked, favorited: !!row.favorited, viewers, downloaders };
    });

    attachHasNote(items, (request as any).user);

    const noPagination = sort === 'likes' || sort === 'views' || sort === 'favorites';
    if (!noPagination && after) {
      // 위 방향 응답: prevCursor = 이번 묶음의 가장 최근 것(더 최근이 남았을 때만)
      return { items, nextCursor: null, prevCursor: rows.length === lim ? makeVideoCursor(rows[0]) : null };
    }
    const nextCursor = noPagination ? null : (rows.length === lim ? makeVideoCursor(rows[rows.length - 1]) : null);
    return { items, nextCursor };
  });

  // 쇼츠형 영상 피드: 전체 갤러리 목록과 분리해 영상만 가볍게 페이지네이션한다.
  app.get('/api/media/videos', { preHandler: authenticate }, async (request) => {
    const { cursor, limit = '12' } = request.query as { cursor?: string; limit?: string };
    const lim = Math.min(Math.max(parseInt(limit) || 12, 1), 24);
    const { userId, role } = (request as any).user;

    const baseQuery = `
      SELECT m.*,
        u.name as uploaderName, u.profileImage as uploaderImage,
        (SELECT COUNT(*) FROM likes WHERE mediaId = m.id) as likeCount,
        (SELECT COUNT(*) FROM comments WHERE mediaId = m.id) as commentCount,
        (SELECT COUNT(*) FROM views WHERE mediaId = m.id) as viewCount,
        (SELECT COUNT(*) FROM shares WHERE mediaId = m.id) as shareCount,
        EXISTS(SELECT 1 FROM likes WHERE mediaId = m.id AND userId = ?) as liked,
        EXISTS(SELECT 1 FROM favorites WHERE mediaId = m.id AND userId = ?) as favorited,
        (SELECT json_group_array(json_object('userId', vu.id, 'name', vu.name, 'profileImage', vu.profileImage))
         FROM (SELECT DISTINCT vw.userId FROM views vw WHERE vw.mediaId = m.id) dv JOIN users vu ON vu.id = dv.userId) as viewersJson,
        (SELECT json_group_array(json_object('userId', du.id, 'name', du.name, 'profileImage', du.profileImage))
         FROM downloads dl JOIN users du ON du.id = dl.userId WHERE dl.mediaId = m.id) as downloadersJson
      FROM media m
      JOIN users u ON u.id = m.uploaderId
      WHERE m.type = 'video'
    `;

    const parsedCursor = parseVideoCursor(cursor);
    let rows: any[];
    if (parsedCursor?.id) {
      rows = db.prepare(baseQuery + ' AND (m.createdAt < ? OR (m.createdAt = ? AND m.id < ?)) ORDER BY m.createdAt DESC, m.id DESC LIMIT ?')
        .all(userId, userId, parsedCursor.createdAt, parsedCursor.createdAt, parsedCursor.id, lim);
    } else if (parsedCursor) {
      rows = db.prepare(baseQuery + ' AND m.createdAt < ? ORDER BY m.createdAt DESC, m.id DESC LIMIT ?')
        .all(userId, userId, parsedCursor.createdAt, lim);
    } else {
      rows = db.prepare(baseQuery + ' ORDER BY m.createdAt DESC, m.id DESC LIMIT ?').all(userId, userId, lim);
    }

    const isMaster = role === 'master';
    const items = rows.map((row: any) => {
      const viewers = isMaster && row.viewersJson ? JSON.parse(row.viewersJson).filter((v: any) => v.userId !== null) : [];
      const downloaders = isMaster && row.downloadersJson ? JSON.parse(row.downloadersJson).filter((d: any) => d.userId !== null) : [];
      const { viewersJson, downloadersJson, ...rest } = row;
      return { ...rest, viewCount: row.viewCount || 0, shareCount: row.shareCount || 0, liked: !!row.liked, favorited: !!row.favorited, viewers, downloaders };
    });

    attachHasNote(items, (request as any).user);

    return { items, nextCursor: rows.length === lim ? makeVideoCursor(rows[rows.length - 1]) : null };
  });

  // 날짜 이동 달력용: 고유 날짜(YYYY-MM-DD) 목록 + 가벼운 변경 버전
  const getMediaVersionSig = (): string => {
    const r = db.prepare(`
      SELECT COUNT(*) as cnt, COALESCE(MAX(id), 0) as maxId, COALESCE(SUM(id), 0) as sumId,
        COALESCE(MAX(createdAt), '') as maxCreatedAt,
        COALESCE(SUM(COALESCE(CAST(strftime('%s', createdAt) AS INTEGER), 0)), 0) as sumTs
      FROM media
    `).get() as any;
    return `${r.cnt}:${r.maxId}:${r.sumId}:${r.maxCreatedAt}:${r.sumTs}`;
  };

  app.get('/api/media/dates', { preHandler: authenticate }, async () => {
    const rows = db.prepare('SELECT DISTINCT substr(createdAt, 1, 10) AS d FROM media ORDER BY d DESC').all() as { d: string | null }[];
    return { days: rows.map(r => r.d).filter((d): d is string => !!d && d.length === 10), version: getMediaVersionSig() };
  });

  // 변경 여부만 빠르게 확인(앱 복귀 시 onlyIfChanged 용)
  app.get('/api/media/version', { preHandler: authenticate }, async () => {
    return { version: getMediaVersionSig() };
  });

  // 서버 셔플 기반 랜덤 재생 (30장 단위 커서 페이징, 짧은 메모리 TTL — 전체 ID 다운로드 대체)
  const RANDOM_TTL_MS = 10 * 60 * 1000;
  const RANDOM_MAX_SEEDS = 60;
  const randomCache = new Map<string, { ids: number[]; at: number }>();

  app.get('/api/media/random', { preHandler: authenticate }, async (request) => {
    const { seed: rawSeed, cursor, limit = '30' } = request.query as {
      seed?: string;
      cursor?: string;
      limit?: string;
    };
    const { userId, role } = (request as any).user;

    const lim = Math.min(Math.max(parseInt(limit, 10) || 30, 1), 50);
    const offset = Math.max(0, parseInt(cursor || '0', 10) || 0);
    const now = Date.now();
    for (const [k, v] of randomCache) {
      if (now - v.at > RANDOM_TTL_MS) randomCache.delete(k);
    }

    const seed = rawSeed && /^[a-zA-Z0-9_-]{4,32}$/.test(rawSeed)
      ? rawSeed
      : crypto.randomBytes(6).toString('hex');
    let entry = randomCache.get(seed);

    if (!entry) {
      const idRows = db.prepare('SELECT id FROM media').all() as { id: number }[];
      const ids = idRows.map(r => r.id);
      for (let i = ids.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
      if (randomCache.size >= RANDOM_MAX_SEEDS) {
        const oldestKey = randomCache.keys().next().value;
        if (oldestKey) randomCache.delete(oldestKey);
      }
      entry = { ids, at: now };
      randomCache.set(seed, entry);
    } else {
      entry.at = now;
    }

    const total = entry.ids.length;
    if (total === 0 || offset >= total) {
      return { seed, items: [], nextCursor: null, total };
    }

    const pageIds = entry.ids.slice(offset, offset + lim);
    const ph = pageIds.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT m.*,
        u.name as uploaderName, u.profileImage as uploaderImage,
        (SELECT COUNT(*) FROM likes WHERE mediaId = m.id) as likeCount,
        (SELECT COUNT(*) FROM comments WHERE mediaId = m.id) as commentCount,
        (SELECT COUNT(*) FROM views WHERE mediaId = m.id) as viewCount,
        (SELECT COUNT(*) FROM shares WHERE mediaId = m.id) as shareCount,
        EXISTS(SELECT 1 FROM likes WHERE mediaId = m.id AND userId = ?) as liked,
        EXISTS(SELECT 1 FROM favorites WHERE mediaId = m.id AND userId = ?) as favorited,
        (SELECT json_group_array(json_object('userId', vu.id, 'name', vu.name, 'profileImage', vu.profileImage))
         FROM (SELECT DISTINCT vw.userId FROM views vw WHERE vw.mediaId = m.id) dv JOIN users vu ON vu.id = dv.userId) as viewersJson,
        (SELECT json_group_array(json_object('userId', du.id, 'name', du.name, 'profileImage', du.profileImage))
         FROM downloads dl JOIN users du ON du.id = dl.userId WHERE dl.mediaId = m.id) as downloadersJson
      FROM media m
      JOIN users u ON u.id = m.uploaderId
      WHERE m.id IN (${ph})
    `).all(userId, userId, ...pageIds) as any[];

    const isMaster = role === 'master';
    const byId = new Map<number, any>();
    for (const row of rows) {
      const viewers = isMaster && row.viewersJson ? JSON.parse(row.viewersJson).filter((v: any) => v.userId !== null) : [];
      const downloaders = isMaster && row.downloadersJson ? JSON.parse(row.downloadersJson).filter((d: any) => d.userId !== null) : [];
      const { viewersJson, downloadersJson, ...rest } = row;
      byId.set(row.id, { ...rest, viewCount: row.viewCount || 0, shareCount: row.shareCount || 0, liked: !!row.liked, favorited: !!row.favorited, viewers, downloaders });
    }
    const items = pageIds.map(id => byId.get(id)).filter(Boolean);

    attachHasNote(items, (request as any).user);
    const nextCursor = offset + lim < total ? String(offset + lim) : null;
    return { seed, items, nextCursor, total };
  });

  // 단일 미디어 상세
  app.get('/api/media/:id', { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { userId, role } = (request as any).user;

    const row = db.prepare(`
      SELECT m.*,
        u.name as uploaderName, u.profileImage as uploaderImage,
        (SELECT COUNT(*) FROM likes WHERE mediaId = m.id) as likeCount,
        (SELECT COUNT(*) FROM comments WHERE mediaId = m.id) as commentCount,
        (SELECT COUNT(*) FROM views WHERE mediaId = m.id) as viewCount,
        (SELECT COUNT(*) FROM shares WHERE mediaId = m.id) as shareCount,
        EXISTS(SELECT 1 FROM likes WHERE mediaId = m.id AND userId = ?) as liked,
        EXISTS(SELECT 1 FROM favorites WHERE mediaId = m.id AND userId = ?) as favorited,
        (SELECT json_group_array(json_object('userId', vu.id, 'name', vu.name, 'profileImage', vu.profileImage))
         FROM (SELECT DISTINCT vw.userId FROM views vw WHERE vw.mediaId = m.id) dv JOIN users vu ON vu.id = dv.userId) as viewersJson,
        (SELECT json_group_array(json_object('userId', du.id, 'name', du.name, 'profileImage', du.profileImage))
         FROM downloads dl JOIN users du ON du.id = dl.userId WHERE dl.mediaId = m.id) as downloadersJson
      FROM media m
      JOIN users u ON u.id = m.uploaderId
      WHERE m.id = ?
    `).get(userId, userId, parseInt(id)) as any;

    if (!row) return reply.code(404).send({ error: 'Not found' });

    const isMaster = role === 'master';
    const viewers = isMaster && row.viewersJson ? JSON.parse(row.viewersJson).filter((v: any) => v.userId !== null) : [];
    const downloaders = isMaster && row.downloadersJson ? JSON.parse(row.downloadersJson).filter((d: any) => d.userId !== null) : [];
    const { viewersJson, downloadersJson, ...rest } = row;
    const item = { ...rest, viewCount: row.viewCount || 0, liked: !!row.liked, favorited: !!row.favorited, viewers, downloaders };
    attachHasNote([item], (request as any).user);
    return item;
  });

  // 업로드 전 중복 체크 (해시)
  app.post('/api/media/check-duplicate', { preHandler: authenticate }, async (request) => {
    const { hash } = request.body as { hash: string };
    if (!hash) return { duplicate: false };
    const existing = db.prepare('SELECT id FROM media WHERE hash = ?').get(hash) as any;
    if (existing || hasPendingHash(hash)) return { duplicate: true, existingId: existing?.id ?? null };
    // 땅콩패밀리에 이미 있는 원본이면 파일을 다시 받지 않고 여기에 공유로 건다.
    const r = shareFromFamily(hash, (request as any).user.userId, false);
    if (r?.result === 'shared') return { duplicate: true, shared: true, existingId: r.id };
    return { duplicate: false, existingId: null };
  });

  // 처리 큐 상태
  app.get('/api/media/processing', { preHandler: authenticate }, async () => {
    return getQueueStatus();
  });

  // 업로드
  app.post('/api/media/upload', { preHandler: authenticate }, async (request, reply) => {
    // 업로드 복원(#3): 기본 활성. env UPLOAD_ENABLED='false'로만 비활성(kill-switch).
    if (process.env.UPLOAD_ENABLED === 'false') {
      return reply.code(403).send({ error: '이 앱에서는 업로드가 비활성화되어 있습니다' });
    }
    const data = await request.file();
    if (!data) return reply.code(400).send({ error: 'No file' });

    const mimeType = data.mimetype;
    const type = mimeType.startsWith('image/') ? 'image' : mimeType.startsWith('video/') ? 'video' : null;
    if (!type) return reply.code(400).send({ error: 'Unsupported file type' });

    const ext = path.extname(data.filename);
    const filename = uuidv4() + ext;
    const filePath = path.join(DATA_DIR, 'originals', filename);

    app.log.info({ originalName: data.filename, mimeType, type }, 'Upload started');

    // 파일 저장 (pipeline으로 안전하게 스트림 처리, 끊김 시 partial 즉시 정리)
    try {
      await pipeline(data.file, fs.createWriteStream(filePath));
    } catch (err) {
      try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch {}
      app.log.warn({ originalName: data.filename, filename, err: String(err) }, 'Upload stream failed → partial 삭제');
      if (!reply.sent) reply.code(499).send({ error: 'Upload interrupted' });
      return;
    }

    const stat = fs.statSync(filePath);
    app.log.info({ originalName: data.filename, size: stat.size, filename }, 'File saved');

    // 빠른 해시: 첫 4MB + 마지막 4MB + 파일 크기 (클라이언트와 동일 방식)
    const fileHash = await computeQuickHash(filePath, stat.size);
    app.log.info({ originalName: data.filename, hash: fileHash.slice(0, 12) }, 'Hash computed');

    const existing = db.prepare('SELECT id FROM media WHERE hash = ?').get(fileHash) as any;
    if (existing) {
      fs.unlinkSync(filePath);
      app.log.info({ originalName: data.filename, existingId: existing.id }, 'Duplicate skipped');
      return { ok: true, duplicate: true, existingId: existing.id };
    }

    const uploaderId = (request as any).user.userId;
    const fromFamily = shareFromFamily(fileHash, uploaderId, true);
    if (fromFamily?.result === 'shared') {
      fs.unlinkSync(filePath);
      app.log.info({ originalName: data.filename, id: fromFamily.id }, 'Family original shared instead of stored');
      return { ok: true, duplicate: true, shared: true, existingId: fromFamily.id };
    }
    if (!enqueue({ filename, originalName: data.filename, mimeType, type, size: stat.size, uploaderId, hash: fileHash })) {
      fs.unlinkSync(filePath);
      app.log.info({ originalName: data.filename }, 'Pending duplicate skipped');
      return { ok: true, duplicate: true, existingId: null };
    }
    app.log.info({ originalName: data.filename, uploaderId, filename }, 'Enqueued for processing');

    return { ok: true, filename };
  });

  // ===== 청크 분할 업로드 (국제망/대용량 영상 타임아웃·중단 복구용) =====
  cleanupStaleChunks();
  const chunkCleanupTimer = setInterval(cleanupStaleChunks, 30 * 60 * 1000);
  chunkCleanupTimer.unref?.();

  app.post('/api/media/upload/init', { preHandler: authenticate }, async (request, reply) => {
    if (process.env.UPLOAD_ENABLED === 'false') {
      return reply.code(403).send({ error: '이 앱에서는 업로드가 비활성화되어 있습니다' });
    }
    const body = request.body as {
      filename?: string;
      mimeType?: string;
      size?: number;
      totalChunks?: number;
      chunkSize?: number;
      hash?: string;
    };
    const originalName = body.filename || '';
    const resolved = resolveMediaType(body.mimeType, originalName);
    if (!originalName || !resolved) return reply.code(400).send({ error: 'Unsupported file type' });

    const size = Number(body.size);
    const totalChunks = Number(body.totalChunks);
    const chunkSize = Number(body.chunkSize);
    if (!Number.isFinite(size) || size <= 0 || size > MAX_UPLOAD_SIZE) {
      return reply.code(400).send({ error: 'Invalid file size' });
    }
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 6000) {
      return reply.code(400).send({ error: 'Invalid totalChunks' });
    }
    if (!Number.isInteger(chunkSize) || chunkSize < 512 * 1024 || chunkSize > 16 * 1024 * 1024) {
      return reply.code(400).send({ error: 'Invalid chunkSize' });
    }
    if (Math.ceil(size / chunkSize) !== totalChunks) {
      return reply.code(400).send({ error: 'Chunk geometry mismatch' });
    }

    if (body.hash) {
      const existing = db.prepare('SELECT id FROM media WHERE hash = ?').get(body.hash) as any;
      if (existing || hasPendingHash(body.hash)) {
        return { ok: true, duplicate: true, existingId: existing?.id ?? null };
      }
      // 땅콩패밀리에 이미 있는 원본이면 파일을 받지 않고 공유로 건다('upload'면 받아서 complete에서 확인).
      const r = shareFromFamily(body.hash, (request as any).user.userId, false);
      if (r?.result === 'shared') return { ok: true, duplicate: true, shared: true, existingId: r.id };
    }

    const uploaderId = (request as any).user.userId;
    const uploadId = uuidv4();
    const chunkKey = crypto.randomBytes(24).toString('hex');
    const chunkDir = path.join(CHUNKS_DIR, uploadId);
    fs.mkdirSync(chunkDir, { recursive: true });
    fs.writeFileSync(path.join(chunkDir, 'meta.json'), JSON.stringify({
      uploadId,
      uploaderId,
      originalName,
      mimeType: resolved.mimeType,
      type: resolved.type,
      size,
      totalChunks,
      chunkSize,
      // 조각 전용 열쇠: 중계 주소(다른 도메인이라 로그인 쿠키가 안 감)로 조각을 보낼 때 로그인 대신 쓴다. 이 올리기의 조각에만 통한다.
      chunkKey,
      createdAt: Date.now(),
    }));

    app.log.info({ uploadId, originalName, size, totalChunks, type: resolved.type }, 'Chunked upload initialized');
    const relayBase = uploadRelayBase();
    return { ok: true, uploadId, relay: relayBase ? { base: relayBase, key: chunkKey } : undefined };
  });

  // 중계를 쓸지: 중계 주소로 들어온 요청에는 Cloudflare가 접속 국가를 붙여 준다. 한국 밖일 때만 쓴다(한국 안에서는 직통이 빠르다).
  app.get('/api/media/upload/relay', async (request) => {
    const country = request.headers['cf-ipcountry'];
    return { use: !!uploadRelayBase() && typeof country === 'string' && country !== 'KR' && country !== 'XX' };
  });

  // 조각은 로그인(쿠키·Bearer) 또는 init이 준 조각 열쇠(X-Upload-Key)로 받는다.
  const chunkAuth = (request: any, reply: any, done: () => void) => {
    if (typeof request.headers['x-upload-key'] === 'string') return done();
    authenticate(request, reply, done);
  };

  app.put('/api/media/upload/chunk/:uploadId/:index', { preHandler: chunkAuth }, async (request, reply) => {
    if (process.env.UPLOAD_ENABLED === 'false') {
      return reply.code(403).send({ error: '이 앱에서는 업로드가 비활성화되어 있습니다' });
    }
    const { uploadId, index } = request.params as { uploadId: string; index: string };
    if (!UUID_RE.test(uploadId)) return reply.code(400).send({ error: 'Invalid uploadId' });
    const chunkIndex = Number(index);
    const chunkDir = path.join(CHUNKS_DIR, uploadId);
    const metaPath = path.join(chunkDir, 'meta.json');
    if (!fs.existsSync(metaPath)) return reply.code(404).send({ error: 'Upload session not found' });

    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const givenKey = request.headers['x-upload-key'];
    if (typeof givenKey === 'string') {
      const want = Buffer.from(String(meta.chunkKey || ''));
      const got = Buffer.from(givenKey);
      if (!want.length || want.length !== got.length || !crypto.timingSafeEqual(want, got)) return reply.code(403).send({ error: 'Forbidden' });
    } else if (meta.uploaderId !== (request as any).user.userId) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.totalChunks) {
      return reply.code(400).send({ error: 'Invalid chunk index' });
    }

    const expectedBytes = chunkIndex < meta.totalChunks - 1
      ? meta.chunkSize
      : meta.size - meta.chunkSize * (meta.totalChunks - 1);

    const tmpPath = path.join(chunkDir, `chunk-${chunkIndex}.part-${Date.now()}`);
    const finalPath = path.join(chunkDir, `chunk-${chunkIndex}`);

    try {
      const body = request.body as NodeJS.ReadableStream | Buffer;
      if (Buffer.isBuffer(body)) {
        fs.writeFileSync(tmpPath, body);
      } else {
        await pipeline(body, fs.createWriteStream(tmpPath));
      }
      const stat = fs.statSync(tmpPath);
      if (stat.size !== expectedBytes) {
        fs.unlinkSync(tmpPath);
        return reply.code(400).send({ error: `Chunk size mismatch (${stat.size} != ${expectedBytes})` });
      }
      fs.renameSync(tmpPath, finalPath);
      const nowSec = Date.now() / 1000;
      try { fs.utimesSync(chunkDir, nowSec, nowSec); } catch {}
      return { ok: true, index: chunkIndex, bytes: stat.size };
    } catch (err) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      app.log.warn({ uploadId, chunkIndex, err: String(err) }, 'Chunk write failed');
      if (!reply.sent) reply.code(499).send({ error: 'Chunk upload interrupted' });
    }
  });

  app.post('/api/media/upload/complete/:uploadId', { preHandler: authenticate }, async (request, reply) => {
    if (process.env.UPLOAD_ENABLED === 'false') {
      return reply.code(403).send({ error: '이 앱에서는 업로드가 비활성화되어 있습니다' });
    }
    const { uploadId } = request.params as { uploadId: string };
    if (!UUID_RE.test(uploadId)) return reply.code(400).send({ error: 'Invalid uploadId' });
    const chunkDir = path.join(CHUNKS_DIR, uploadId);
    const metaPath = path.join(chunkDir, 'meta.json');
    if (!fs.existsSync(metaPath)) return reply.code(404).send({ error: 'Upload session not found' });

    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const { userId } = (request as any).user;
    if (meta.uploaderId !== userId) return reply.code(403).send({ error: 'Forbidden' });

    const missing: number[] = [];
    for (let i = 0; i < meta.totalChunks; i++) {
      if (!fs.existsSync(path.join(chunkDir, `chunk-${i}`))) missing.push(i);
    }
    if (missing.length > 0) {
      return reply.code(400).send({ error: 'Missing chunks', missing });
    }

    const ext = path.extname(meta.originalName) || (meta.type === 'video' ? '.mp4' : '.jpg');
    const filename = uuidv4() + ext;
    const filePath = path.join(DATA_DIR, 'originals', filename);

    try {
      await assembleChunks(chunkDir, meta.totalChunks, filePath);
    } catch (err) {
      app.log.error({ uploadId, err: String(err) }, 'Chunk assembly failed');
      return reply.code(500).send({ error: 'Assembly failed' });
    } finally {
      try { fs.rmSync(chunkDir, { recursive: true, force: true }); } catch {}
    }

    const stat = fs.statSync(filePath);
    if (stat.size !== meta.size) {
      try { fs.unlinkSync(filePath); } catch {}
      return reply.code(400).send({ error: 'Assembled file size mismatch' });
    }

    const fileHash = await computeQuickHash(filePath, stat.size);
    const existing = db.prepare('SELECT id FROM media WHERE hash = ?').get(fileHash) as any;
    if (existing) {
      fs.unlinkSync(filePath);
      app.log.info({ originalName: meta.originalName, existingId: existing.id }, 'Chunked upload duplicate skipped');
      return { ok: true, duplicate: true, existingId: existing.id };
    }

    const fromFamily = shareFromFamily(fileHash, meta.uploaderId, true);
    if (fromFamily?.result === 'shared') {
      fs.unlinkSync(filePath);
      app.log.info({ originalName: meta.originalName, id: fromFamily.id }, 'Chunked upload: family original shared instead of stored');
      return { ok: true, duplicate: true, shared: true, existingId: fromFamily.id };
    }

    if (!enqueue({
      filename,
      originalName: meta.originalName,
      mimeType: meta.mimeType,
      type: meta.type,
      size: stat.size,
      uploaderId: meta.uploaderId,
      hash: fileHash,
    })) {
      fs.unlinkSync(filePath);
      app.log.info({ originalName: meta.originalName }, 'Chunked upload pending duplicate skipped');
      return { ok: true, duplicate: true, existingId: null };
    }

    app.log.info({ uploadId, originalName: meta.originalName, size: stat.size, filename }, 'Chunked upload completed & enqueued');
    return { ok: true, filename };
  });

  // 날짜 수정
  app.patch('/api/media/:id', { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { userId, role } = (request as any).user;
    const { createdAt } = request.body as { createdAt: string };
    const mediaId = parseInt(id);

    const media = db.prepare('SELECT uploaderId, hash, filename FROM media WHERE id = ?').get(mediaId) as { uploaderId: number; hash: string | null; filename: string } | undefined;
    if (!media) return reply.code(404).send({ error: 'Not found' });
    if (media.uploaderId !== userId && role !== 'master') {
      return reply.code(403).send({ error: 'Forbidden' });
    }

    // YY-MM-DD HH:mm 또는 YYYY-MM-DD HH:mm:ss 형태 허용
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(createdAt)) {
      return reply.code(400).send({ error: 'Invalid date format' });
    }

    const fullDate = createdAt.length === 16 ? createdAt + ':00' : createdAt;
    if (media.hash) {
      db.prepare('UPDATE media SET createdAt = ? WHERE id = ? OR hash = ? OR filename = ?').run(fullDate, mediaId, media.hash, media.filename);
    } else {
      db.prepare('UPDATE media SET createdAt = ? WHERE id = ? OR filename = ?').run(fullDate, mediaId, media.filename);
    }

    // 같은 원본(hash/filename)을 땅콩패밀리 DB에도 동기화
    // (Peanut World는 peanut-family.db를 직접 읽으므로 3개 앱 모두 자동 반영됨)
    if (familyDb) {
      try {
        const synced = media.hash
          ? familyDb.prepare('UPDATE media SET createdAt = ?, takenAt = ? WHERE hash = ? OR filename = ?').run(fullDate, fullDate, media.hash, media.filename)
          : familyDb.prepare('UPDATE media SET createdAt = ?, takenAt = ? WHERE filename = ?').run(fullDate, fullDate, media.filename);
        app.log.info({ mediaId, createdAt: fullDate, syncedRows: synced.changes }, 'Synced media date to peanut-family.db');
      } catch (err) {
        app.log.error({ err, mediaId }, 'Failed to sync media date to peanut-family.db');
      }
    }

    return { ok: true, createdAt: fullDate };
  });

  // 삭제
  app.delete('/api/media/:id', { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { userId, role } = (request as any).user;

    const media = db.prepare('SELECT * FROM media WHERE id = ?').get(parseInt(id)) as any;
    if (!media) return reply.code(404).send({ error: 'Not found' });

    if (media.uploaderId !== userId && role !== 'master') {
      return reply.code(403).send({ error: 'Forbidden' });
    }

    // 외부 소스 파일은 삭제하지 않음 (원본은 다른 앱에 속함)
    if (!media.source || media.source === 'local') {
      const originalPath = path.join(DATA_DIR, 'originals', media.filename);
      const thumbPath = path.join(DATA_DIR, 'thumbnails', media.filename + '.webp');
      const hlsDir = path.join(DATA_DIR, 'hls', media.filename);
      if (fs.existsSync(originalPath)) fs.unlinkSync(originalPath);
      if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath);
      if (fs.existsSync(hlsDir)) fs.rmSync(hlsDir, { recursive: true });
    }

    db.prepare('DELETE FROM media WHERE id = ?').run(parseInt(id));
    return { ok: true };
  });

  // 원본 파일 서빙 (Range Request 지원)
  app.get('/api/media/:id/file', { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const media = db.prepare('SELECT filename, mimeType, size, source FROM media WHERE id = ?').get(parseInt(id)) as any;
    if (!media) return reply.code(404).send({ error: 'Not found' });

    const filePath = path.join(resolveDataDir(media.source), 'originals', media.filename);
    if (!fs.existsSync(filePath)) return reply.code(404).send({ error: 'File not found' });

    const range = request.headers.range;
    const stat = fs.statSync(filePath);

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0]);
      const end = parts[1] ? parseInt(parts[1]) : stat.size - 1;
      const chunkSize = end - start + 1;

      reply.code(206).headers({
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': media.mimeType,
      });
      return reply.send(fs.createReadStream(filePath, { start, end }));
    }

    reply.headers({
      'Content-Length': stat.size,
      'Content-Type': media.mimeType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': MEDIA_CACHE,
    });
    return reply.send(fs.createReadStream(filePath));
  });

  // 썸네일 서빙
  app.get('/api/media/:id/thumb', { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const media = db.prepare('SELECT filename, type, source FROM media WHERE id = ?').get(parseInt(id)) as any;
    if (!media) return reply.code(404).send({ error: 'Not found' });

    // ?w=640|1280 → 고해상도 파생본. 없으면 원본에서 만들어 캐시한다.
    // (실패하면 아래 300px 썸네일로 조용히 폴백)
    const width = parseDerivativeWidth((request.query as any)?.w);
    if (width) {
      const deriv = await ensureDerivative(resolveDataDir(media.source), media.filename, media.type, width);
      if (deriv) {
        reply.headers({
          'Content-Type': 'image/webp',
          'Cache-Control': MEDIA_CACHE,
        });
        return reply.send(fs.createReadStream(deriv));
      }
    }

    // 파생본(?w=)을 못 만들어 300px로 대신 줄 때는 그 주소에 오래 남지 않게 한다(다음에 다시 시도).
    const thumbCache = width ? 'private, no-cache' : MEDIA_CACHE;
    const thumbPath = path.join(resolveDataDir(media.source), 'thumbnails', media.filename + '.webp');
    if (!fs.existsSync(thumbPath)) {
      // 썸네일이 애초에 안 만들어진 항목(전체의 0.02% 수준)은 갤러리에 빈 칸으로 남는다.
      // 원본에서 한 번 만들어 캐시하고 그걸 내려준다.
      const rescued = await ensureDerivative(resolveDataDir(media.source), media.filename, media.type, 640);
      if (!rescued) return reply.code(404).send({ error: 'Thumbnail not found' });
      reply.headers({
        'Content-Type': 'image/webp',
        'Cache-Control': thumbCache,
      });
      return reply.send(fs.createReadStream(rescued));
    }

    reply.headers({
      'Content-Type': 'image/webp',
      'Cache-Control': thumbCache,
    });
    return reply.send(fs.createReadStream(thumbPath));
  });

  // HLS playlist 서빙
  app.get('/api/media/:id/hls/playlist.m3u8', { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const media = db.prepare('SELECT filename, source FROM media WHERE id = ?').get(parseInt(id)) as any;
    if (!media) return reply.code(404).send({ error: 'Not found' });

    const playlistPath = path.join(resolveDataDir(media.source), 'hls', media.filename, 'playlist.m3u8');
    if (!fs.existsSync(playlistPath)) return reply.code(404).send({ error: 'HLS not available' });

    reply.headers({
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Cache-Control': 'no-cache',
    });
    return reply.send(versionedPlaylist(playlistPath));
  });

  // HLS segment 서빙
  app.get('/api/media/:id/hls/:segment', { preHandler: authenticate }, async (request, reply) => {
    const { id, segment } = request.params as { id: string; segment: string };
    if (segment.includes('/') || segment.includes('\\') || segment.includes('..')) {
      return reply.code(400).send({ error: 'Invalid segment' });
    }
    const media = db.prepare('SELECT filename, source FROM media WHERE id = ?').get(parseInt(id)) as any;
    if (!media) return reply.code(404).send({ error: 'Not found' });

    const segmentPath = path.join(resolveDataDir(media.source), 'hls', media.filename, segment);
    if (!fs.existsSync(segmentPath)) return reply.code(404).send({ error: 'Segment not found' });

    const contentType = segment.endsWith('.ts') ? 'video/mp2t' : 'video/mp4';
    reply.headers({
      'Content-Type': contentType,
      'Cache-Control': MEDIA_CACHE,
    });
    return reply.send(fs.createReadStream(segmentPath));
  });

  // 다운로드 (원본 다운로드 + 기록)
  app.get('/api/media/:id/download', { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = (request as any).user.userId;

    const media = db.prepare('SELECT filename, originalName, mimeType, size, source FROM media WHERE id = ?').get(parseInt(id)) as any;
    if (!media) return reply.code(404).send({ error: 'Not found' });

    const filePath = path.join(resolveDataDir(media.source), 'originals', media.filename);
    if (!fs.existsSync(filePath)) return reply.code(404).send({ error: 'File not found' });

    // 다운로드 기록
    db.prepare('INSERT OR IGNORE INTO downloads (mediaId, userId) VALUES (?, ?)').run(parseInt(id), userId);

    // Content-Length는 DB 값이 아니라 실제 파일 크기를 사용한다.
    // (예전 업로드는 후처리로 파일 크기가 DB값과 달라져, DB값을 쓰면 다운로드가 잘렸음)
    const stat = fs.statSync(filePath);
    // 한글 파일명은 RFC 5987(filename*)로 보내고, 구형 클라이언트용 ASCII 폴백을 함께 준다.
    const safeName = media.originalName.replace(/[\r\n"]/g, '_');
    const asciiName = safeName.replace(/[^\x20-\x7e]/g, '_');
    reply.headers({
      'Content-Type': media.mimeType,
      'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
      'Content-Length': stat.size,
    });
    return reply.send(fs.createReadStream(filePath));
  });

  // ===== 갤러리 이벤트 자막 (날짜 범위 → 'N일차' 자동) =====
  // ===== 가족 앱 공유 범위 조회/변경 (master 전용) =====
  //
  // 여기(친척앱)에 있는 사진도 원본은 가족 앱 소유다. 관리자가 사진을 보다가
  // "이건 땅땅&콩콩에서 내리자" 또는 "이건 외부까지 열자" 싶을 때 가족 앱으로
  // 건너가지 않아도 되게, 해시로 원본을 찾아 플래그만 바꾼다.
  // 파일과 이 앱의 media 행은 건드리지 않는다.

  /** 이 앱의 media.id → 가족 앱 media 행 (해시 매칭). 없으면 null. */
  function findFamilyMedia(mediaId: number): any | null {
    if (!familyDb) return null;
    const row = db.prepare('SELECT hash FROM media WHERE id = ?').get(mediaId) as { hash: string | null } | undefined;
    if (!row?.hash) return null;
    try {
      return familyDb.prepare(
        "SELECT id, visibility, externalShared FROM media WHERE hash = ? ORDER BY CASE visibility WHEN 'shared' THEN 0 ELSE 1 END, id LIMIT 1"
      ).get(row.hash) || null;
    } catch (err) {
      console.error('[scope] 가족 앱 조회 실패:', err);
      return null;
    }
  }

  app.get('/api/media/:id/family-scope', { preHandler: authenticate }, async (request, reply) => {
    const { role } = (request as any).user;
    if (role !== 'master') return reply.code(403).send({ error: 'Forbidden' });
    const fam = findFamilyMedia(parseInt((request.params as { id: string }).id));
    if (!fam) return { linked: false, shared: false, externalShared: false };
    return { linked: true, familyMediaId: fam.id, shared: fam.visibility === 'shared', externalShared: !!fam.externalShared };
  });

  app.post('/api/media/:id/family-scope', { preHandler: authenticate }, async (request, reply) => {
    const { role } = (request as any).user;
    if (role !== 'master') return reply.code(403).send({ error: 'Forbidden' });
    if (!familyDb) return reply.code(400).send({ error: '가족 앱 연결 불가' });

    const fam = findFamilyMedia(parseInt((request.params as { id: string }).id));
    if (!fam) return reply.code(404).send({ error: '가족 앱에서 원본을 찾지 못했어요' });

    const { shared, externalShared } = request.body as { shared?: boolean; externalShared?: boolean };

    try {
      if (typeof shared === 'boolean') {
        if (shared) {
          familyDb.prepare("UPDATE media SET visibility = 'shared', ownerId = NULL WHERE id = ?").run(fam.id);
        } else {
          // 공유를 내리면 더 넓은 범위도 함께 내려간다(가족 앱 unshare와 같은 불변식).
          familyDb.prepare("UPDATE media SET visibility = 'private', ownerId = uploaderId, externalShared = 0, externalSharedAt = NULL WHERE id = ?").run(fam.id);
          familyDb.prepare('DELETE FROM album_items WHERE mediaId = ?').run(fam.id);
        }
      }
      if (typeof externalShared === 'boolean') {
        if (externalShared) {
          // 공유 상태일 때만 외부 공개 가능 — 가족 앱과 같은 규칙
          familyDb.prepare(
            "UPDATE media SET externalShared = 1, externalSharedAt = datetime('now', '+9 hours') WHERE id = ? AND visibility = 'shared'"
          ).run(fam.id);
        } else {
          familyDb.prepare('UPDATE media SET externalShared = 0, externalSharedAt = NULL WHERE id = ?').run(fam.id);
        }
      }
      const after = familyDb.prepare('SELECT visibility, externalShared FROM media WHERE id = ?').get(fam.id) as any;
      return { ok: true, shared: after.visibility === 'shared', externalShared: !!after.externalShared };
    } catch (err) {
      request.log.error(err, 'family-scope 변경 실패');
      return reply.code(500).send({ error: '변경하지 못했어요' });
    }
  });

  app.get('/api/gallery-events', { preHandler: authenticate }, async () => {
    return db.prepare('SELECT id, startDate, endDate, title, color FROM gallery_events ORDER BY startDate DESC').all();
  });

  app.post('/api/gallery-events', { preHandler: authenticate }, async (request, reply) => {
    const { userId, role } = (request as any).user;
    if (role !== 'master') return reply.code(403).send({ error: '관리자만 가능합니다' });
    let { startDate, endDate, title, color } = request.body as { startDate: string; endDate: string; title: string; color?: string };
    if (!title?.trim()) return reply.code(400).send({ error: '제목을 입력하세요' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      return reply.code(400).send({ error: '날짜 형식 오류' });
    }
    if (endDate < startDate) [startDate, endDate] = [endDate, startDate];
    const r = db.prepare('INSERT INTO gallery_events (startDate, endDate, title, color, createdBy) VALUES (?, ?, ?, ?, ?)')
      .run(startDate, endDate, title.trim(), color || '#946b2d', userId);
    return db.prepare('SELECT id, startDate, endDate, title, color FROM gallery_events WHERE id = ?').get(r.lastInsertRowid);
  });

  app.patch('/api/gallery-events/:id', { preHandler: authenticate }, async (request, reply) => {
    if ((request as any).user.role !== 'master') return reply.code(403).send({ error: '관리자만 가능합니다' });
    const { id } = request.params as { id: string };
    let { startDate, endDate, title, color } = request.body as { startDate: string; endDate: string; title: string; color?: string };
    if (!title?.trim()) return reply.code(400).send({ error: '제목을 입력하세요' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      return reply.code(400).send({ error: '날짜 형식 오류' });
    }
    if (endDate < startDate) [startDate, endDate] = [endDate, startDate];
    const ev = db.prepare('SELECT id FROM gallery_events WHERE id = ?').get(parseInt(id));
    if (!ev) return reply.code(404).send({ error: 'Not found' });
    db.prepare('UPDATE gallery_events SET startDate = ?, endDate = ?, title = ?, color = ? WHERE id = ?')
      .run(startDate, endDate, title.trim(), color || '#946b2d', parseInt(id));
    return db.prepare('SELECT id, startDate, endDate, title, color FROM gallery_events WHERE id = ?').get(parseInt(id));
  });

  app.delete('/api/gallery-events/:id', { preHandler: authenticate }, async (request, reply) => {
    if ((request as any).user.role !== 'master') return reply.code(403).send({ error: '관리자만 가능합니다' });
    const { id } = request.params as { id: string };
    db.prepare('DELETE FROM gallery_events WHERE id = ?').run(parseInt(id));
    return { ok: true };
  });

  // 구 앱 → 신규 앱(family) 단방향 적용 (복사本, 신규 앱은 이후 독립 수정 가능)
  app.post('/api/gallery-events/:id/apply-to-family', { preHandler: authenticate }, async (request, reply) => {
    if ((request as any).user.role !== 'master') return reply.code(403).send({ error: '관리자만 가능합니다' });
    if (!familyDb) return reply.code(400).send({ error: '신규 앱 연결 불가' });
    const { id } = request.params as { id: string };
    const ev = db.prepare('SELECT startDate, endDate, title, color FROM gallery_events WHERE id = ?').get(parseInt(id)) as any;
    if (!ev) return reply.code(404).send({ error: 'Not found' });
    // 신규 앱 DB에 테이블 보장 (배포 순서 무관하게)
    familyDb.exec(`CREATE TABLE IF NOT EXISTS gallery_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, startDate TEXT NOT NULL, endDate TEXT NOT NULL,
      title TEXT NOT NULL, color TEXT NOT NULL DEFAULT '#E8943A', createdBy INTEGER,
      createdAt TEXT DEFAULT (datetime('now', '+9 hours'))
    )`);
    // 같은 기간+제목이 이미 있으면 갱신, 없으면 삽입 (중복 방지)
    const existing = familyDb.prepare('SELECT id FROM gallery_events WHERE startDate = ? AND endDate = ? AND title = ?')
      .get(ev.startDate, ev.endDate, ev.title) as any;
    if (existing) {
      familyDb.prepare('UPDATE gallery_events SET color = ? WHERE id = ?').run(ev.color, existing.id);
    } else {
      familyDb.prepare('INSERT INTO gallery_events (startDate, endDate, title, color, createdBy) VALUES (?, ?, ?, ?, NULL)')
        .run(ev.startDate, ev.endDate, ev.title, ev.color);
    }
    return { ok: true };
  });
}

const CHUNK_SIZE = 4 * 1024 * 1024; // 4MB

async function computeQuickHash(filePath: string, fileSize: number): Promise<string> {
  const hash = crypto.createHash('sha256');

  if (fileSize <= CHUNK_SIZE) {
    // 작은 파일: 전체 해시
    const data = fs.readFileSync(filePath);
    hash.update(data);
  } else {
    // 큰 파일: head 4MB + tail 4MB + 파일 크기
    const fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(CHUNK_SIZE);
    const tail = Buffer.alloc(CHUNK_SIZE);
    fs.readSync(fd, head, 0, CHUNK_SIZE, 0);
    fs.readSync(fd, tail, 0, CHUNK_SIZE, fileSize - CHUNK_SIZE);
    fs.closeSync(fd);
    hash.update(head);
    hash.update(tail);
    const sizeBuf = Buffer.alloc(8);
    sizeBuf.writeDoubleBE(fileSize);
    hash.update(sizeBuf);
  }

  return hash.digest('hex');
}
