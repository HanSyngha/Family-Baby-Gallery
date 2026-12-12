// 갤러리에서 하루 이야기로 나갔다 돌아올 때, 보던 날짜로 되돌아오기 위한 표시.
// 그 화면은 갤러리 밖이라 갤러리가 통째로 다시 만들어진다 — 표시가 없으면 가장 최근 날짜에서 시작한다.
const KEY = 'galleryReturnDate';
const MAX_AGE_MS = 60 * 60 * 1000;

export function markGalleryReturn(date: string) {
  try { sessionStorage.setItem(KEY, JSON.stringify({ date, at: Date.now() })); } catch { /* 저장 못 해도 동작에는 지장 없다 */ }
}

/** 표시를 꺼내고 지운다. 없거나 오래됐으면 null. */
export function takeGalleryReturn(): string | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    sessionStorage.removeItem(KEY);
    const v = JSON.parse(raw) as { date?: string; at?: number };
    if (!v.date || !/^\d{4}-\d{2}-\d{2}$/.test(v.date) || !v.at || Date.now() - v.at > MAX_AGE_MS) return null;
    return v.date;
  } catch { return null; }
}
