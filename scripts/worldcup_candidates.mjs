// 짱짱월드컵 후보 1차 추리기: 가족이 남긴 반응으로 점수를 매겨 달마다 고르게 뽑는다. DB는 읽기만 한다.
// 컨테이너 /app 에서: docker exec -i -w /app peanut-peanut-1 node --input-type=module - < scripts/worldcup_candidates.mjs
import Database from 'better-sqlite3';
const TOTAL = 192, PER_DAY = 2;
const db = new Database('data/peanut.db', { readonly: true });
const media = db.prepare(`SELECT id, hash, createdAt, duration FROM media WHERE type='video'
  AND createdAt >= '2026-01-01' AND createdAt < '2027-01-01' AND (duration IS NULL OR duration >= 3)`).all();
const people = t => new Map(db.prepare(`SELECT mediaId, COUNT(DISTINCT userId) n FROM ${t} GROUP BY mediaId`).all().map(r => [r.mediaId, r.n]));
const [likes, comments, favorites, downloads, views] = ['likes', 'comments', 'favorites', 'downloads', 'views'].map(people);
const story = new Set(), noted = new Set();
try {
  const notes = new Database(`${process.env.FAMILY_DATA_DIR}/peanut-notes.db`, { readonly: true });
  for (const { text } of notes.prepare('SELECT text FROM day_notes').all()) for (const m of (text || '').matchAll(/photo:([^)\s]+)/g)) story.add(m[1]);
  for (const { key } of notes.prepare("SELECT key FROM media_notes WHERE text <> ''").all()) noted.add(key);
} catch { /* 기록이 없으면 반응만으로 */ }
const byMonth = new Map();
for (const m of media) byMonth.set(m.createdAt.slice(0, 7), [...(byMonth.get(m.createdAt.slice(0, 7)) ?? []), m]);
for (const list of byMonth.values()) {
  const avg = list.reduce((s, m) => s + (views.get(m.id) ?? 0), 0) / list.length;   // 달마다 보는 사람 수가 달라 그 달 평균과 견준다
  for (const m of list) {
    m.why = { 좋아요: likes.get(m.id) ?? 0, 저장: favorites.get(m.id) ?? 0, 내려받기: downloads.get(m.id) ?? 0, 댓글: comments.get(m.id) ?? 0, 이야기: story.has(m.hash) ? 1 : 0 };
    m.score = 3 * m.why.좋아요 + 4 * m.why.저장 + 3 * m.why.내려받기 + 1.5 * Math.max(0, m.why.댓글 - 1) + 0.5 * Math.min(1, m.why.댓글)
      + 3 * m.why.이야기 + (noted.has(m.hash) ? 0.5 : 0) + 0.7 * ((views.get(m.id) ?? 0) - avg);
  }
  list.sort((a, b) => b.score - a.score);
}
const picked = [], perDay = new Map(), queues = [...byMonth.values()];
for (let round = 0; picked.length < TOTAL && queues.some(q => q.length); round++) for (const q of queues) {
  while (q.length && picked.length < TOTAL) {
    const m = q.shift(), day = m.createdAt.slice(0, 10);
    if ((perDay.get(day) ?? 0) >= PER_DAY) continue;
    perDay.set(day, (perDay.get(day) ?? 0) + 1); picked.push(m); break;
  }
}
console.log(JSON.stringify(picked.map(({ id, createdAt, duration, score, why }) => ({ id, createdAt, duration, score: +score.toFixed(1), why }))));
