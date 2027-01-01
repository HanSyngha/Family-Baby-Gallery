import type { FastifyInstance } from 'fastify';
import { authenticate } from '../auth.js';
import db from '../db.js';

export function registerUserRoutes(app: FastifyInstance) {
  // 전체 사용자 목록 + 활동 통계 (master만, 승인 대기 맨 위)
  app.get('/api/users', { preHandler: authenticate }, async (request, reply) => {
    const { role } = (request as any).user;
    if (role !== 'master') return reply.code(403).send({ error: 'Forbidden' });

    const users = db.prepare(`
      SELECT u.id, u.name, u.profileImage, u.role, u.status, u.intro, u.requestedAt, u.decidedAt,
        u.provider, u.createdAt, u.banned,
        (SELECT COUNT(*) FROM media WHERE uploaderId = u.id) as uploadCount,
        (SELECT COUNT(*) FROM views WHERE userId = u.id) as viewCount,
        (SELECT COUNT(*) FROM downloads WHERE userId = u.id) as downloadCount,
        (SELECT COUNT(*) FROM likes WHERE userId = u.id) as likeCount,
        (SELECT COUNT(*) FROM comments WHERE userId = u.id) as commentCount
      FROM users u
      ORDER BY CASE u.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
               u.createdAt ASC
    `).all();

    return users;
  });

  // 승인 대기 인원 수 (master만)
  app.get('/api/users/pending-count', { preHandler: authenticate }, async (request, reply) => {
    const { role } = (request as any).user;
    if (role !== 'master') return reply.code(403).send({ error: 'Forbidden' });
    const row = db.prepare("SELECT COUNT(*) AS c FROM users WHERE status = 'pending'").get() as { c: number };
    return { count: row.c };
  });

  // 승인 / 거절 / 대기 전환 (master만)
  app.post('/api/users/:id/decide', { preHandler: authenticate }, async (request, reply) => {
    const { role, userId: adminId } = (request as any).user;
    if (role !== 'master') return reply.code(403).send({ error: 'Forbidden' });

    const targetId = parseInt((request.params as { id: string }).id, 10);
    const { status } = (request.body || {}) as { status?: string };
    if (!status || !['approved', 'rejected', 'pending'].includes(status)) {
      return reply.code(400).send({ error: '잘못된 상태' });
    }
    const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(targetId) as any;
    if (!target) return reply.code(404).send({ error: 'Not found' });
    if (target.role === 'master') return reply.code(400).send({ error: '관리자는 변경할 수 없습니다' });

    db.prepare("UPDATE users SET status = ?, decidedAt = datetime('now', '+9 hours'), decidedBy = ? WHERE id = ?")
      .run(status, adminId, targetId);
    if (status !== 'approved') {
      db.prepare("UPDATE device_sessions SET revokedAt = datetime('now', '+9 hours') WHERE userId = ? AND revokedAt IS NULL").run(targetId);
    }
    console.log(`[ADMIN] user=${targetId} status=${status} by=${adminId}`);
    return { ok: true, status };
  });

  // 사용자 차단/해제 (master만)
  app.post('/api/users/:id/ban', { preHandler: authenticate }, async (request, reply) => {
    const { role } = (request as any).user;
    if (role !== 'master') return reply.code(403).send({ error: 'Forbidden' });

    const targetId = parseInt((request.params as { id: string }).id, 10);
    const target = db.prepare('SELECT role FROM users WHERE id = ?').get(targetId) as any;
    if (!target) return reply.code(404).send({ error: 'Not found' });
    if (target.role === 'master') return reply.code(400).send({ error: 'Cannot ban master' });

    const { banned } = request.body as { banned: boolean };
    db.prepare('UPDATE users SET banned = ? WHERE id = ?').run(banned ? 1 : 0, targetId);
    if (banned) {
      db.prepare("UPDATE device_sessions SET revokedAt = datetime('now', '+9 hours') WHERE userId = ? AND revokedAt IS NULL").run(targetId);
    }
    return { ok: true };
  });

  // 사용자 삭제 (master만)
  app.delete('/api/users/:id', { preHandler: authenticate }, async (request, reply) => {
    const { role } = (request as any).user;
    if (role !== 'master') return reply.code(403).send({ error: 'Forbidden' });

    const targetId = parseInt((request.params as { id: string }).id, 10);
    const target = db.prepare('SELECT role FROM users WHERE id = ?').get(targetId) as any;
    if (!target) return reply.code(404).send({ error: 'Not found' });
    if (target.role === 'master') return reply.code(400).send({ error: 'Cannot delete master' });

    db.transaction(() => {
      db.prepare('DELETE FROM device_sessions WHERE userId = ?').run(targetId);
      db.prepare('DELETE FROM newyear_verse_draws WHERE userId = ?').run(targetId);
      db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
    })();
    console.log(`[ADMIN] deleted user=${targetId}`);
    return { ok: true };
  });
}
