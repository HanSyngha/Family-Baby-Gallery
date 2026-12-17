import type { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import db from '../db.js';
import { authenticate } from '../auth.js';

// 한시 기능 기간 (KST 기준, 포함). 이 두 상수만 바꾸면 전체 켜고 끄기 제어.
const XMAS_AUTO_POPUP_UNTIL = '2026-12-25';
const XMAS_VIEW_UNTIL = '2026-12-31';

const XMAS_DIR = path.resolve('data/xmas');
const MANIFEST_PATH = path.join(XMAS_DIR, 'manifest.json');
const STICKER_FILE_RE = /^[a-z0-9_-]+\.webp$/i;

interface StickerEntry {
  file: string;
  day: number;
}

interface ManifestCache {
  mtimeMs: number;
  list: StickerEntry[];
  byFile: Map<string, StickerEntry>;
}

let manifestCache: ManifestCache | null = null;

function loadManifest(): ManifestCache {
  try {
    const stat = fs.statSync(MANIFEST_PATH);
    if (manifestCache && manifestCache.mtimeMs === stat.mtimeMs) {
      return manifestCache;
    }
    const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const list: StickerEntry[] = [];
    const byFile = new Map<string, StickerEntry>();
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (
          item &&
          typeof item.file === 'string' &&
          STICKER_FILE_RE.test(item.file) &&
          typeof item.day === 'number' &&
          Number.isFinite(item.day)
        ) {
          const entry = { file: item.file, day: Math.round(item.day) };
          list.push(entry);
          byFile.set(entry.file, entry);
        }
      }
    }
    manifestCache = { mtimeMs: stat.mtimeMs, list, byFile };
    return manifestCache;
  } catch {
    return { mtimeMs: 0, list: [], byFile: new Map() };
  }
}

function nowKst(): string {
  return new Date(Date.now() + 9 * 3600_000).toISOString().replace('T', ' ').slice(0, 19);
}

function todayKst(): string {
  return nowKst().slice(0, 10);
}

const CHOICES_PER_DAY = 5;

/** 오늘 이 사람이 고를 수 있는 스티커 5장 — 사람·날짜로 정해져 하루 동안 같다. 아직 안 달린 것 우선. */
function pickTodayChoices(userId: number, today: string, list: StickerEntry[], placedFiles: Set<string>): StickerEntry[] {
  const rank = (s: StickerEntry) =>
    crypto.createHash('sha256').update(`${userId}:${today}:xmas2026:${s.file}`).digest().readUInt32BE(0);
  const byRank = (a: StickerEntry, b: StickerEntry) => rank(a) - rank(b);
  const unplaced = list.filter(s => !placedFiles.has(s.file)).sort(byRank);
  const placed = list.filter(s => placedFiles.has(s.file)).sort(byRank);
  return [...unplaced, ...placed].slice(0, CHOICES_PER_DAY);
}

export function registerXmasRoutes(app: FastifyInstance) {
  // 스티커 이미지 서빙 (로그인 필수, UUID/무작위 파일명 immutable 캐시)
  app.get('/api/xmas/stickers/:file', { preHandler: authenticate }, async (request, reply) => {
    const { file } = request.params as { file: string };
    if (!STICKER_FILE_RE.test(file)) {
      return reply.code(404).send({ error: 'Not found' });
    }
    const { byFile } = loadManifest();
    if (!byFile.has(file)) {
      return reply.code(404).send({ error: 'Not found' });
    }
    const fullPath = path.join(XMAS_DIR, file);
    if (!fs.existsSync(fullPath)) {
      return reply.code(404).send({ error: 'Not found' });
    }
    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    reply.header('Content-Type', 'image/webp');
    return reply.send(fs.createReadStream(fullPath));
  });

  // 트리 현황 + 오늘의 스티커
  app.get('/api/xmas', { preHandler: authenticate }, async (request) => {
    const user = (request as any).user as { userId: number; role: string };
    const today = todayKst();
    const manifest = loadManifest();
    const active = today <= XMAS_VIEW_UNTIL && manifest.list.length > 0;
    const autoPopup = active && today <= XMAS_AUTO_POPUP_UNTIL;

    if (!active) {
      return {
        active: false,
        autoPopup: false,
        today,
        ornaments: [],
        placedToday: false,
        todayOrnamentId: null,
        todaySticker: null,
        todayChoices: [],
      };
    }

    const rows = db.prepare(`
      SELECT o.id, o.userId, o.sticker, o.x, o.y, o.angle, o.createdAt, u.name AS userName
      FROM xmas_ornaments o
      JOIN users u ON u.id = o.userId
      ORDER BY o.createdAt ASC, o.id ASC
    `).all() as {
      id: number;
      userId: number;
      sticker: string;
      x: number;
      y: number;
      angle: number | null;
      createdAt: string;
      userName: string;
    }[];

    const placedFiles = new Set<string>();
    let todayOrnamentId: number | null = null;

    const ornaments = rows.map(r => {
      placedFiles.add(r.sticker);
      if (r.userId === user.userId && r.createdAt.slice(0, 10) === today) {
        todayOrnamentId = r.id;
      }
      return {
        id: r.id,
        userId: r.userId,
        userName: r.userName,
        sticker: r.sticker,
        day: manifest.byFile.get(r.sticker)?.day ?? 0,
        x: r.x,
        y: r.y,
        angle: r.angle,
        createdAt: r.createdAt,
        canDelete: r.userId === user.userId || user.role === 'master',
      };
    });

    const placedToday = todayOrnamentId !== null;
    const todayChoices = placedToday
      ? []
      : pickTodayChoices(user.userId, today, manifest.list, placedFiles);
    const todaySticker = todayChoices[0] ?? null;

    return {
      active,
      autoPopup,
      today,
      ornaments,
      placedToday,
      todayOrnamentId,
      todaySticker,
      todayChoices,
    };
  });

  // 스티커 달기 (로그인 사용자, 한 사람 하루 1개 KST 기준)
  app.post('/api/xmas/ornaments', { preHandler: authenticate }, async (request, reply) => {
    const user = (request as any).user as { userId: number; role: string };
    const today = todayKst();
    const manifest = loadManifest();
    if (today > XMAS_VIEW_UNTIL || manifest.list.length === 0) {
      return reply.code(403).send({ error: '크리스마스 트리 기간이 끝났어요.' });
    }

    const body = (request.body || {}) as { sticker?: unknown; x?: unknown; y?: unknown; angle?: unknown };
    if (typeof body.sticker !== 'string' || !manifest.byFile.has(body.sticker)) {
      return reply.code(400).send({ error: '올바른 스티커가 아니에요.' });
    }
    if (
      typeof body.x !== 'number' || !Number.isFinite(body.x) || body.x < 0 || body.x > 1 ||
      typeof body.y !== 'number' || !Number.isFinite(body.y) || body.y < 0 || body.y > 1
    ) {
      return reply.code(400).send({ error: '트리 안의 자리를 눌러 주세요.' });
    }

    const existing = db.prepare(
      'SELECT id FROM xmas_ornaments WHERE userId = ? AND substr(createdAt, 1, 10) = ? LIMIT 1',
    ).get(user.userId, today) as { id: number } | undefined;
    if (existing) {
      return reply.code(409).send({ error: '오늘은 이미 트리에 달았어요. 내일 또 달 수 있어요!' });
    }

    const createdAt = nowKst();
    const x = Math.round(body.x * 10000) / 10000;
    const y = Math.round(body.y * 10000) / 10000;
    const angle = typeof body.angle === 'number' && Number.isFinite(body.angle) && Math.abs(body.angle) <= 3.1416
      ? Math.round(body.angle * 10000) / 10000
      : null;
    const res = db.prepare(
      'INSERT INTO xmas_ornaments (userId, sticker, x, y, angle, createdAt) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(user.userId, body.sticker, x, y, angle, createdAt);

    const u = db.prepare('SELECT name FROM users WHERE id = ?').get(user.userId) as { name: string } | undefined;
    const entry = manifest.byFile.get(body.sticker)!;

    return reply.code(201).send({
      id: Number(res.lastInsertRowid),
      userId: user.userId,
      userName: u?.name || '가족',
      sticker: body.sticker,
      day: entry.day,
      x,
      y,
      angle,
      createdAt,
      canDelete: true,
    });
  });

  // 스티커 지우기 (본인 또는 master)
  app.delete('/api/xmas/ornaments/:id', { preHandler: authenticate }, async (request, reply) => {
    const user = (request as any).user as { userId: number; role: string };
    const id = Number((request.params as { id: string }).id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: '잘못된 요청이에요.' });
    }
    const row = db.prepare('SELECT id, userId FROM xmas_ornaments WHERE id = ?').get(id) as
      | { id: number; userId: number }
      | undefined;
    if (!row) {
      return reply.code(404).send({ error: '이미 지워졌어요.' });
    }
    if (row.userId !== user.userId && user.role !== 'master') {
      return reply.code(403).send({ error: '내가 단 스티커만 지울 수 있어요.' });
    }
    db.prepare('DELETE FROM xmas_ornaments WHERE id = ?').run(id);
    return { ok: true };
  });
}
