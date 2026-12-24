import type { FastifyInstance } from 'fastify';
import db from '../db.js';
import { authenticate } from '../auth.js';
import { notesAdminFamilyId } from '../notes-access.js';

// 짱짱월드컵 (한시 기능, 2026-12-26~). 기간은 KST 기준, 그날까지 포함.
const AUTO_POPUP_UNTIL = '2026-12-31';
const VIEW_UNTIL = '2027-01-10';
const YEAR_FROM = '2026-01-01';
const YEAR_TO = '2027-01-01';
const POOL_SIZE = 64;
const MIN_SECONDS = 3;
const POINTS = { first: 3, second: 2, third: 1 };

const todayKst = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);

/**
 * 후보 64개는 올해 영상 중 무작위로 한 번만 뽑아 모두에게 같게 준다(사람마다 다르면 표가 거의 안 겹쳐 순위가 안 나온다).
 * 뽑힌 영상이 지워졌으면 그 수만큼 새로 채운다.
 */
const ensurePool = db.transaction((): number[] => {
  db.prepare('DELETE FROM worldcup_pool WHERE mediaId NOT IN (SELECT id FROM media)').run();
  const have = (db.prepare('SELECT COUNT(*) AS n FROM worldcup_pool').get() as { n: number }).n;
  if (have < POOL_SIZE) {
    db.prepare(`
      INSERT INTO worldcup_pool (mediaId)
      SELECT MIN(id) FROM media
      WHERE type = 'video' AND createdAt >= ? AND createdAt < ? AND (duration IS NULL OR duration >= ?)
        AND id NOT IN (SELECT mediaId FROM worldcup_pool)
        AND (hash IS NULL OR hash NOT IN (SELECT m.hash FROM worldcup_pool p JOIN media m ON m.id = p.mediaId WHERE m.hash IS NOT NULL))
      GROUP BY COALESCE(hash, id)
      ORDER BY RANDOM() LIMIT ?
    `).run(YEAR_FROM, YEAR_TO, MIN_SECONDS, POOL_SIZE - have);
  }
  return (db.prepare('SELECT mediaId FROM worldcup_pool ORDER BY mediaId').all() as { mediaId: number }[]).map(r => r.mediaId);
});

interface VoteRow { userId: number; name: string; first: number; second: number; third1: number; third2: number; createdAt: string }

function ranking(isAdmin: boolean) {
  const votes = db.prepare(`
    SELECT v.userId, u.name, v.first, v.second, v.third1, v.third2, v.createdAt
    FROM worldcup_votes v JOIN users u ON u.id = v.userId ORDER BY v.createdAt, v.userId
  `).all() as VoteRow[];
  const score = new Map<number, { points: number; firsts: number; voters: { name: string; place: 1 | 2 | 3 }[] }>();
  const add = (id: number, place: 1 | 2 | 3, name: string) => {
    const s = score.get(id) ?? { points: 0, firsts: 0, voters: [] };
    s.points += place === 1 ? POINTS.first : place === 2 ? POINTS.second : POINTS.third;
    if (place === 1) s.firsts++;
    s.voters.push({ name, place });
    score.set(id, s);
  };
  for (const v of votes) {
    add(v.first, 1, v.name); add(v.second, 2, v.name); add(v.third1, 3, v.name); add(v.third2, 3, v.name);
  }
  const media = db.prepare('SELECT id, filename, createdAt FROM media WHERE id = ?');
  const rows = [...score].flatMap(([id, s]) => {
    const m = media.get(id) as { id: number; filename: string; createdAt: string } | undefined;
    return m ? [{ ...m, ...s }] : [];
  }).sort((a, b) => b.points - a.points || b.firsts - a.firsts || a.createdAt.localeCompare(b.createdAt));

  let rank = 0;
  const items = rows.map((r, i) => {
    const prev = rows[i - 1];
    if (!prev || prev.points !== r.points || prev.firsts !== r.firsts) rank = i + 1; // 점수가 같으면 1등을 많이 받은 쪽이 위, 그것도 같으면 공동
    const base = { rank, id: r.id, filename: r.filename, createdAt: r.createdAt };
    return isAdmin ? { ...base, points: r.points, voters: r.voters.sort((a, b) => a.place - b.place) } : base;
  });
  if (!isAdmin) return { items };
  const known = new Map(rows.map(r => [r.id, { id: r.id, filename: r.filename, createdAt: r.createdAt }]));
  const pick = (id: number) => known.get(id) ?? null;
  return {
    items,
    people: votes.map(v => ({ name: v.name, at: v.createdAt, first: pick(v.first), second: pick(v.second), thirds: [pick(v.third1), pick(v.third2)] })),
  };
}

export function registerWorldcupRoutes(app: FastifyInstance) {
  app.get('/api/worldcup', { preHandler: authenticate }, async (request) => {
    const user = (request as any).user as { userId: number };
    const today = todayKst();
    if (today > VIEW_UNTIL) return { active: false };
    const pool = ensurePool();
    if (pool.length < POOL_SIZE) return { active: false };
    const done = !!db.prepare('SELECT 1 FROM worldcup_votes WHERE userId = ?').get(user.userId);
    const base = { active: true, autoPopup: today <= AUTO_POPUP_UNTIL, done };
    // 순위는 자기 월드컵을 마친 사람에게만(먼저 보면 선택이 따라간다)
    if (done) return { ...base, ranking: ranking(notesAdminFamilyId(user) !== null) };
    const media = db.prepare(`SELECT id, filename, createdAt FROM media WHERE id IN (${pool.map(() => '?').join(',')})`).all(...pool);
    return { ...base, candidates: media };
  });

  app.post('/api/worldcup', { preHandler: authenticate }, async (request, reply) => {
    const user = (request as any).user as { userId: number };
    if (todayKst() > VIEW_UNTIL) return reply.code(403).send({ error: '짱짱월드컵이 끝났어요.' });
    const body = (request.body || {}) as { first?: unknown; second?: unknown; thirds?: unknown };
    const ids = [body.first, body.second, ...(Array.isArray(body.thirds) ? body.thirds : [])];
    const inPool = db.prepare('SELECT 1 FROM worldcup_pool WHERE mediaId = ?');
    if (ids.length !== 4 || new Set(ids).size !== 4 || !ids.every(id => Number.isInteger(id) && inPool.get(id))) {
      return reply.code(400).send({ error: '결과를 저장하지 못했어요.' });
    }
    // 한 사람 한 번 — 이미 있으면 처음 결과를 그대로 둔다
    const res = db.prepare('INSERT OR IGNORE INTO worldcup_votes (userId, first, second, third1, third2) VALUES (?, ?, ?, ?, ?)')
      .run(user.userId, ...ids);
    console.log(`[Worldcup] vote user=${user.userId} new=${res.changes}`);
    return { active: true, autoPopup: true, done: true, ranking: ranking(notesAdminFamilyId(user) !== null) };
  });
}
