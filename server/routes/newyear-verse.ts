import type { FastifyInstance } from 'fastify';
import fs from 'fs';
import path from 'path';
import db from '../db.js';
import { authenticate, requireApproved } from '../auth.js';
import { notesAdminFamilyId } from '../notes-access.js';

const POOL_FILE = path.resolve('data/newyear-verse-pool.json');
const IMAGES_DIR = path.resolve('data/newyear-verses');
const CHOICES_COUNT = 5;

interface PoolCard {
  id: number;
  image: string;
  ref: string;
  text: string;
  cardText: string;
  photoId?: number;
  pose?: string;
}

interface DrawRow {
  userId: number;
  name: string;
  profileImage: string | null;
  cardId: number;
  drawnAt: string;
}

function readPool(): PoolCard[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(POOL_FILE, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.filter((c): c is PoolCard => (
    !!c &&
    Number.isInteger(c.id) &&
    typeof c.image === 'string' &&
    /^[A-Za-z0-9_.-]+\.(jpg|jpeg|png|webp)$/i.test(c.image) &&
    typeof c.ref === 'string' &&
    typeof c.text === 'string'
  ));
}

function shuffle<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function safeCard(c: PoolCard) {
  return {
    id: c.id,
    ref: c.ref,
    text: c.text,
    cardText: c.cardText || c.text,
    v: c.image,
  };
}

function buildState(user: { userId: number; role?: string }) {
  const pool = readPool();
  if (pool.length === 0) return { active: false as const };

  const isAdmin = notesAdminFamilyId(user) !== null;
  const cardById = new Map(pool.map(c => [c.id, c]));

  const draws = db.prepare(`
    SELECT d.userId, u.name, u.profileImage, d.cardId, d.drawnAt
    FROM newyear_verse_draws d
    JOIN users u ON u.id = d.userId
    ORDER BY d.drawnAt DESC, d.userId ASC
  `).all() as DrawRow[];

  const drawnCardIds = new Set(draws.map(d => d.cardId));
  const ownDraw = draws.find(d => d.userId === user.userId);
  const mineCard = ownDraw ? cardById.get(ownDraw.cardId) : undefined;

  const others = draws.flatMap(d => {
    const c = cardById.get(d.cardId);
    if (!c) return [];
    return [{
      userId: d.userId,
      name: d.name,
      profileImage: d.profileImage,
      drawnAt: d.drawnAt,
      isMe: d.userId === user.userId,
      card: safeCard(c),
    }];
  });

  const drawByCardId = new Map(draws.map(d => [d.cardId, d]));
  const allCards = isAdmin
    ? pool.map(c => {
        const d = drawByCardId.get(c.id);
        return {
          ...safeCard(c),
          drawnBy: d ? { userId: d.userId, name: d.name, drawnAt: d.drawnAt } : null,
        };
      })
    : undefined;

  const base = {
    active: true as const,
    total: pool.length,
    drawnCount: draws.length,
    isAdmin,
    others,
    ...(allCards ? { allCards } : {}),
  };

  if (ownDraw && mineCard) {
    return {
      ...base,
      autoPopup: false,
      done: true,
      mine: {
        userId: ownDraw.userId,
        drawnAt: ownDraw.drawnAt,
        card: safeCard(mineCard),
      },
    };
  }

  const remaining = pool.filter(c => !drawnCardIds.has(c.id));
  const choices = shuffle(remaining).slice(0, CHOICES_COUNT).map(c => c.id);
  return {
    ...base,
    autoPopup: choices.length > 0,
    done: false,
    choices,
    mine: null,
  };
}

export function registerNewYearVerseRoutes(app: FastifyInstance) {
  app.get('/api/newyear-verse', { preHandler: [authenticate, requireApproved] }, async (request) => {
    const user = (request as any).user as { userId: number; role?: string };
    return buildState(user);
  });

  app.post('/api/newyear-verse/draw', { preHandler: [authenticate, requireApproved] }, async (request, reply) => {
    const user = (request as any).user as { userId: number; role?: string };
    const pool = readPool();
    if (pool.length === 0) return reply.code(404).send({ error: '말씀 카드가 아직 준비되지 않았어요.' });

    const body = (request.body || {}) as { cardId?: unknown };
    const requestedId = Number.isInteger(body.cardId) ? (body.cardId as number) : null;
    const poolIds = new Set(pool.map(c => c.id));

    const drawTx = db.transaction(() => {
      const existing = db.prepare('SELECT cardId FROM newyear_verse_draws WHERE userId = ?').get(user.userId) as { cardId: number } | undefined;
      if (existing) return existing.cardId;

      const taken = new Set(
        (db.prepare('SELECT cardId FROM newyear_verse_draws').all() as { cardId: number }[]).map(r => r.cardId)
      );
      const remaining = pool.filter(c => !taken.has(c.id)).map(c => c.id);
      if (remaining.length === 0) return null;

      let chosen: number;
      if (requestedId !== null && poolIds.has(requestedId) && !taken.has(requestedId)) {
        chosen = requestedId;
      } else {
        chosen = remaining[Math.floor(Math.random() * remaining.length)];
      }

      db.prepare('INSERT INTO newyear_verse_draws (userId, cardId) VALUES (?, ?)').run(user.userId, chosen);
      console.log(`[NewYearVerse] draw user=${user.userId} card=${chosen}`);
      return chosen;
    });

    const chosen = drawTx();
    if (chosen === null) {
      return reply.code(409).send({ error: '준비된 말씀 카드가 모두 뽑혔어요.' });
    }
    return buildState(user);
  });

  app.get('/api/newyear-verse/image/:cardId', { preHandler: [authenticate, requireApproved] }, async (request, reply) => {
    const user = (request as any).user as { userId: number; role?: string };
    const { cardId: rawId } = request.params as { cardId: string };
    const { download } = (request.query || {}) as { download?: string };
    const cardId = Number.parseInt(rawId, 10);
    if (!Number.isInteger(cardId)) return reply.code(400).send({ error: '잘못된 카드 번호예요.' });

    const pool = readPool();
    const card = pool.find(c => c.id === cardId);
    if (!card) return reply.code(404).send({ error: '카드를 찾을 수 없어요.' });

    const isAdmin = notesAdminFamilyId(user) !== null;
    if (!isAdmin) {
      const drawn = db.prepare('SELECT 1 FROM newyear_verse_draws WHERE cardId = ?').get(cardId);
      if (!drawn) return reply.code(403).send({ error: '아직 뽑히지 않은 카드예요.' });
    }

    const filePath = path.join(IMAGES_DIR, path.basename(card.image));
    if (!filePath.startsWith(IMAGES_DIR) || !fs.existsSync(filePath)) {
      return reply.code(404).send({ error: '카드 이미지 파일이 없어요.' });
    }

    const ext = path.extname(filePath).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    reply.header('Content-Type', mime);
    reply.header('Cache-Control', 'private, no-cache');
    if (download === '1') {
      reply.header('Content-Disposition', `attachment; filename="2027-newyear-verse-${cardId}${ext}"`);
    }
    return reply.send(fs.createReadStream(filePath));
  });
}
