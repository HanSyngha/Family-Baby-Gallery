import type { FastifyInstance } from 'fastify';
import { authenticate, requireApproved } from '../auth.js';
import db from '../db.js';
import { getNotesDb } from '../notes-db.js';
import { notesAdminFamilyId } from '../notes-access.js';

// 타임라인: 설이가 태어난 날부터 지금까지를 해·달로 훑고 큰 일을 짚어 준다.
// 큰 일 = 설이가 태어난 날 + 사건 기록(전부) + 달마다 몇 개(많이 찍은 날, 관리자에게는 하루 이야기 제목이 있는 날도).
// 하루 이야기 제목은 관리자(승하·하람)에게만 보낸다 — 친척에게는 나가지 않는다.

const BIRTH = '2026-02-19';   // 설이 생일(이 앱에는 babies 표가 없어 game.ts처럼 상수로 둔다)
const BUSY_MIN = 12;
const PICKS_PER_MONTH = 4;
const CACHE_MS = 5 * 60 * 1000;

type Item = { date: string; endDate?: string; kind: 'milestone' | 'event' | 'story' | 'busy'; title: string | null; count: number; cover: { id: number; v: string } | null };
type Month = { ym: string; total: number; items: Item[] };
type Year = { year: string; total: number; months: Month[] };
const cache = new Map<string, { at: number; data: { years: Year[]; total: number; first: string | null } }>();

export function registerTimelineRoutes(app: FastifyInstance) {
  app.get('/api/timeline', { preHandler: [authenticate, requireApproved] }, async (request) => {
    const admin = notesAdminFamilyId((request as any).user) != null;
    const key = admin ? 'admin' : 'viewer';
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;

    const days = db.prepare(
      `SELECT substr(createdAt, 1, 10) AS d, COUNT(*) AS n FROM media WHERE createdAt >= '1990' GROUP BY d ORDER BY d DESC`,
    ).all() as { d: string; n: number }[];
    const dayMap = new Map(days.map(r => [r.d, r.n]));
    const coverStmt = db.prepare(
      `SELECT id, filename FROM media INDEXED BY idx_media_created
       WHERE createdAt >= @from AND createdAt < @to ORDER BY (type = 'image') DESC, createdAt LIMIT 1 OFFSET @skip`,
    );
    const cover = (date: string, endDate?: string) => {
      const range = { from: `${date} 00:00:00`, to: `${endDate ?? date} 99` };
      const n = dayMap.get(date) ?? 0;
      const row = (coverStmt.get({ ...range, skip: endDate ? 0 : Math.floor(Math.min(n, 40) / 3) }) ?? coverStmt.get({ ...range, skip: 0 })) as { id: number; filename: string } | undefined;
      return row ? { id: row.id, v: row.filename } : null;
    };

    const byMonth = new Map<string, Item[]>();
    const push = (it: Item) => { const ym = it.date.slice(0, 7); byMonth.set(ym, [...(byMonth.get(ym) || []), it]); };
    const taken = new Set<string>([BIRTH]);
    push({ date: BIRTH, kind: 'milestone', title: '설이가 태어난 날', count: dayMap.get(BIRTH) ?? 0, cover: cover(BIRTH) });

    const events = db.prepare('SELECT startDate, endDate, title FROM gallery_events ORDER BY startDate, id').all() as { startDate: string; endDate: string; title: string }[];
    // 같은 기간에 사건이 여러 건이면(오타를 고치며 새로 생긴 것 등) 나중에 만든 하나만 보여 준다
    const lastOfRange = new Map<string, number>();
    events.forEach((e, i) => lastOfRange.set(`${e.startDate}|${e.endDate}`, i));
    for (const [i, e] of events.entries()) {
      if (lastOfRange.get(`${e.startDate}|${e.endDate}`) !== i) continue;
      let count = 0;
      for (const r of days) if (r.d >= e.startDate && r.d <= e.endDate) { count += r.n; taken.add(r.d); }
      if (!count) continue;
      push({ date: e.startDate, endDate: e.endDate !== e.startDate ? e.endDate : undefined, kind: 'event', title: e.title, count, cover: cover(e.startDate, e.endDate) });
    }

    const storyTitle = new Map<string, string>();
    const notes = admin ? getNotesDb() : null;
    if (notes) {
      const rows = notes.prepare("SELECT date, text FROM day_notes WHERE text IS NOT NULL AND text != ''").all() as { date: string; text: string }[];
      for (const r of rows) {
        const first = r.text.split('\n')[0].trim();
        if (first.startsWith('# ') && first.length > 2) storyTitle.set(r.date, first.slice(2).trim());
      }
    }
    const monthDays = new Map<string, { d: string; n: number }[]>();
    for (const r of days) monthDays.set(r.d.slice(0, 7), [...(monthDays.get(r.d.slice(0, 7)) || []), r]);
    if (!monthDays.has(BIRTH.slice(0, 7))) monthDays.set(BIRTH.slice(0, 7), []);
    for (const [ym, list] of monthDays) {
      const room = Math.max(0, PICKS_PER_MONTH - (byMonth.get(ym) || []).filter(i => i.kind !== 'milestone').length);
      const picks = list
        .filter(r => !taken.has(r.d) && (storyTitle.has(r.d) || r.n >= BUSY_MIN))
        .sort((a, b) => b.n - a.n || Number(storyTitle.has(b.d)) - Number(storyTitle.has(a.d)))
        .slice(0, room);
      for (const r of picks) {
        const title = storyTitle.get(r.d) ?? null;
        push({ date: r.d, kind: title ? 'story' : 'busy', title, count: r.n, cover: cover(r.d) });
      }
    }

    const years = new Map<string, Year>();
    for (const [ym, list] of [...monthDays].sort((a, b) => b[0].localeCompare(a[0]))) {
      const total = list.reduce((a, r) => a + r.n, 0);
      const yr = years.get(ym.slice(0, 4)) ?? { year: ym.slice(0, 4), total: 0, months: [] };
      yr.total += total;
      yr.months.push({ ym, total, items: (byMonth.get(ym) || []).sort((a, b) => b.date.localeCompare(a.date)) });
      years.set(ym.slice(0, 4), yr);
    }
    const data = { years: [...years.values()], total: days.reduce((a, r) => a + r.n, 0), first: days.length ? days[days.length - 1].d : null };
    cache.set(key, { at: Date.now(), data });
    return data;
  });
}
