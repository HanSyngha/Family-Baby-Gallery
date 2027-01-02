import type { FastifyInstance } from 'fastify';
import fs from 'fs';
import path from 'path';
import { authenticate, requireApproved } from '../auth.js';
import db from '../db.js';
import { sendPushToMasters } from '../push.js';

export interface ActiveSurvey {
  key: string;
  title: string;
  body: string;
  yesLabel: string;
  noLabel: string;
  memoPrompt?: string;
  active?: boolean;
}

const SURVEY_PATH = path.resolve('data', 'active-survey.json');

function loadActiveSurvey(): ActiveSurvey | null {
  try {
    if (!fs.existsSync(SURVEY_PATH)) return null;
    const raw = fs.readFileSync(SURVEY_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ActiveSurvey>;
    if (!parsed || parsed.active === false) return null;
    if (
      typeof parsed.key !== 'string' || !parsed.key.trim() ||
      typeof parsed.title !== 'string' || !parsed.title.trim() ||
      typeof parsed.body !== 'string' ||
      typeof parsed.yesLabel !== 'string' || !parsed.yesLabel.trim() ||
      typeof parsed.noLabel !== 'string' || !parsed.noLabel.trim()
    ) {
      return null;
    }
    return {
      key: parsed.key.trim(),
      title: parsed.title.trim(),
      body: parsed.body,
      yesLabel: parsed.yesLabel.trim(),
      noLabel: parsed.noLabel.trim(),
      memoPrompt: typeof parsed.memoPrompt === 'string' && parsed.memoPrompt.trim()
        ? parsed.memoPrompt.trim()
        : undefined,
      active: true,
    };
  } catch {
    return null;
  }
}

export function registerSurveyRoutes(app: FastifyInstance) {
  app.get('/api/survey/active', { preHandler: [authenticate, requireApproved] }, async (request) => {
    const survey = loadActiveSurvey();
    if (!survey) return { active: false, survey: null };

    const { userId } = (request as any).user;
    const existing = db
      .prepare('SELECT answer FROM user_surveys WHERE surveyKey = ? AND userId = ?')
      .get(survey.key, userId) as { answer: string } | undefined;

    if (existing) return { active: false, survey: null };
    return { active: true, survey };
  });

  app.post('/api/survey/respond', { preHandler: [authenticate, requireApproved] }, async (request, reply) => {
    const survey = loadActiveSurvey();
    if (!survey) return reply.code(400).send({ error: '진행 중인 설문이 없습니다' });

    const body = (request.body || {}) as { key?: string; answer?: string; memo?: string };
    if (body.key !== survey.key) {
      return reply.code(400).send({ error: '설문 정보가 일치하지 않습니다' });
    }
    if (body.answer !== 'yes' && body.answer !== 'no') {
      return reply.code(400).send({ error: '잘못된 응답입니다' });
    }

    const memo = typeof body.memo === 'string' ? body.memo.trim().slice(0, 200) : '';
    const { userId, name } = (request as any).user;

    const prev = db
      .prepare('SELECT answer, memo FROM user_surveys WHERE surveyKey = ? AND userId = ?')
      .get(survey.key, userId) as { answer: string; memo: string } | undefined;

    db.prepare(`
      INSERT OR REPLACE INTO user_surveys (surveyKey, userId, answer, memo, createdAt)
      VALUES (?, ?, ?, ?, datetime('now', '+9 hours'))
    `).run(survey.key, userId, body.answer, memo);

    if (body.answer === 'yes') {
      const isFirstYes = !prev || prev.answer !== 'yes';
      const hasNewMemo = memo.length > 0 && memo !== (prev?.memo || '');
      if (isFirstYes || hasNewMemo) {
        const userName = name || '사용자';
        sendPushToMasters(
          '설문 응답 도착',
          `${userName}님: "${survey.yesLabel}"${memo ? ` (${memo})` : ''}`,
          '/',
          'survey-response'
        );
      }
    }

    return { ok: true };
  });

  app.get('/api/survey/results', { preHandler: authenticate }, async (request, reply) => {
    const { role } = (request as any).user;
    if (role !== 'master') return reply.code(403).send({ error: 'Forbidden' });

    const survey = loadActiveSurvey();
    if (!survey) return { survey: null, responses: [], pendingUsers: [] };

    const responses = db.prepare(`
      SELECT s.userId, u.name, s.answer, s.memo, s.createdAt
      FROM user_surveys s
      JOIN users u ON u.id = s.userId
      WHERE s.surveyKey = ?
      ORDER BY CASE s.answer WHEN 'yes' THEN 0 ELSE 1 END, s.createdAt DESC
    `).all(survey.key);

    const pendingUsers = db.prepare(`
      SELECT id, name
      FROM users
      WHERE status = 'approved'
        AND COALESCE(banned, 0) = 0
        AND id NOT IN (SELECT userId FROM user_surveys WHERE surveyKey = ?)
      ORDER BY createdAt ASC
    `).all(survey.key);

    return { survey, responses, pendingUsers };
  });
}
