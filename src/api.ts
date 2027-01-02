const BASE = '/api';

// 올리기 중계(Cloudflare 터널): 서버 init이 relay를 주면 중계 주소에 '한국 밖에서 올리는 중인지'를 묻고, 맞을 때만 조각을 그쪽으로 보낸다.
// 싱가포르→한국 직통 길이 연결 하나당 초당 0.15MB로 묶여 있어서다(2026-12-09 실측). 서버의 data/upload-relay.json이 없으면 relay가 오지 않는다.
type UploadRelay = { base: string; key: string };
const relayUse = new Map<string, { at: number; use: boolean }>();
async function shouldUseRelay(base: string): Promise<boolean> {
  const cached = relayUse.get(base);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.use;
  let use = false;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    const r = await fetch(`${base}/api/media/upload/relay`, { signal: ctl.signal, cache: 'no-store' });
    clearTimeout(timer);
    use = r.ok && (await r.json()).use === true;
  } catch { use = false; }
  relayUse.set(base, { at: Date.now(), use });
  return use;
}
function putChunkViaRelay(relay: UploadRelay, path: string, blob: Blob, onLoaded: (loaded: number) => void): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', relay.base + path);
    xhr.timeout = 90_000;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Upload-Key', relay.key);
    xhr.upload.onprogress = (e) => onLoaded(e.loaded);
    xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
    xhr.onerror = () => reject(Object.assign(new Error('네트워크 오류'), { status: 0 }));
    xhr.ontimeout = () => reject(Object.assign(new Error('시간 초과'), { status: 408 }));
    xhr.onabort = () => reject(Object.assign(new Error('업로드 중단됨'), { status: 0 }));
    xhr.send(blob);
  });
}

// 사진·영상 주소의 캐시 버전. 서버가 미디어를 1년 캐시(immutable)로 내려주므로,
// 썸네일·파생본을 같은 파일명으로 다시 만들었을 때만 이 값을 올려 모든 기기가 새로 받게 한다.
const MEDIA_CV = '1';
const IS_PWA = typeof window !== 'undefined' && window.matchMedia('(display-mode: standalone)').matches;
type RefreshResult = 'ok' | 'unauthorized' | 'error';
let refreshPromise: Promise<RefreshResult> | null = null;

export class ApiError extends Error {
  status: number;
  code?: string;
  data?: any;
  constructor(message: string, status: number, code?: string, data?: any) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

function buildFetchOptions(fetchOptions?: RequestInit): RequestInit {
  return {
    credentials: 'include',
    ...fetchOptions,
    headers: {
      'X-App-Mode': IS_PWA ? 'pwa' : 'browser',
      ...(!fetchOptions?.body || fetchOptions.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...fetchOptions?.headers,
    },
  };
}

// access 만료(401) 시 refresh 쿠키로 한 번 갱신 후 재시도. 동시 다발 401은 갱신 1회로 합친다.
async function refreshSession(): Promise<RefreshResult> {
  if (!refreshPromise) {
    refreshPromise = fetch(BASE + '/auth/refresh', buildFetchOptions({ method: 'POST' }))
      .then((res): RefreshResult => {
        if (res.ok) return 'ok';
        if (res.status === 401 || res.status === 403) return 'unauthorized';
        return 'error';
      })
      .catch((): RefreshResult => 'error')
      .finally(() => { refreshPromise = null; });
  }
  return refreshPromise;
}

function takePrefetch(url: string): Promise<Response> | null {
  if (typeof window === 'undefined') return null;
  const pf = (window as unknown as { __PF__?: Record<string, Promise<Response>> }).__PF__;
  if (!pf || !(url in pf)) return null;
  const p = pf[url];
  delete pf[url];
  return p;
}

async function request<T>(url: string, options?: RequestInit & { skipAuthRedirect?: boolean }): Promise<T> {
  const { skipAuthRedirect, ...fetchOptions } = options || {};
  const isGet = !fetchOptions.method || fetchOptions.method.toUpperCase() === 'GET';
  let res: Response | null = null;
  if (isGet) {
    const pf = takePrefetch(url);
    if (pf) {
      const pfRes = await pf.catch(() => null);
      // 401·오류 응답은 버리고 아래 정상 요청(리프레시·에러 처리) 흐름으로 넘긴다.
      if (pfRes && pfRes.ok) res = pfRes;
    }
  }
  if (!res) {
    res = await fetch(BASE + url, buildFetchOptions(fetchOptions));
  }
  if (res.status === 401 && url !== '/auth/refresh' && url !== '/auth/logout') {
    const refreshed = await refreshSession();
    if (refreshed === 'ok') {
      res = await fetch(BASE + url, buildFetchOptions(fetchOptions));
    } else if (refreshed === 'error') {
      throw new ApiError('서버에 연결할 수 없어요', 0);
    }
  }
  if (res.status === 401) {
    if (!skipAuthRedirect && !window.location.pathname.startsWith('/login')) {
      window.location.href = '/login';
    }
    throw new ApiError('Unauthorized', 401);
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({})) as any;
    throw new ApiError(data.error || res.statusText || `HTTP ${res.status}`, res.status, data.code, data);
  }
  return res.json();
}

export interface User {
  id: number;
  name: string;
  profileImage: string | null;
  role: string;
  status?: 'approved' | 'pending' | 'rejected';
  intro?: string;
  createdAt: string;
  notesEnabled?: boolean;
}

export interface MediaItem {
  id: number;
  uploaderId: number;
  filename: string;
  originalName: string;
  mimeType: string;
  type: 'image' | 'video';
  size: number;
  width: number | null;
  height: number | null;
  duration: number | null;
  createdAt: string;
  uploadedAt: string | null;
  uploaderName: string;
  uploaderImage: string | null;
  likeCount: number;
  commentCount: number;
  viewCount: number;
  shareCount: number;
  liked: boolean;
  favorited: boolean;
  viewers: { userId: number; name: string; profileImage: string | null }[];
  downloaders: { userId: number; name: string; profileImage: string | null }[];
  hasNote?: boolean;
}

export interface NoteAuthor {
  id: number;
  name: string;
}

export interface NoteInfo {
  text: string | null;
  updatedBy?: NoteAuthor | null;
  updatedAt?: string | null;
  unavailable?: boolean;
}

export interface NoteRevision {
  id: number;
  text: string;
  editedBy: NoteAuthor;
  editedAt: string;
}

export interface ResolvedNoteMedia {
  mediaId: number;
  type: 'image' | 'video';
  width: number | null;
  height: number | null;
}

export interface DayNotePhoto {
  mediaId: number;
  key: string;
  type: 'image' | 'video';
  takenAt: string;
  width: number | null;
  height: number | null;
}

export interface GalleryEvent {
  id: number;
  startDate: string;
  endDate: string;
  title: string;
  color: string;
}
export type GalleryEventInput = { startDate: string; endDate: string; title: string; color: string };

export interface Comment {
  id: number;
  content: string;
  createdAt: string;
  userId: number;
  name: string;
  profileImage: string | null;
  parentId: number | null;
  editedAt: string | null;
}

export interface TimelineItem {
  date: string; endDate?: string; kind: 'milestone' | 'event' | 'story' | 'busy'; title: string | null;
  count: number; cover: { id: number; v: string } | null;
}
export interface Timeline {
  total: number; first: string | null;
  years: { year: string; total: number; months: { ym: string; total: number; items: TimelineItem[] }[] }[];
}

export interface WorldcupVideo { id: number; filename: string; createdAt: string }
/** points·voters·people은 승하·하람에게만 온다 */
export interface WorldcupRankItem extends WorldcupVideo {
  rank: number;
  points?: number;
  voters?: { name: string; place: 1 | 2 | 3 }[];
}
export interface WorldcupPicks {
  first: WorldcupVideo | null;
  second: WorldcupVideo | null;
  thirds: (WorldcupVideo | null)[];
}
export interface WorldcupPerson extends WorldcupPicks {
  name: string;
  at: string;
}
export interface WorldcupState {
  active: boolean;
  autoPopup?: boolean;
  done?: boolean;
  candidates?: WorldcupVideo[];
  /** count = 참여한 사람 수, mine = 내가 뽑은 것 */
  ranking?: { items: WorldcupRankItem[]; count?: number; mine?: WorldcupPicks | null; people?: WorldcupPerson[] };
}

export interface NewYearVerseCard {
  id: number;
  ref: string;
  text: string;
  cardText: string;
  v?: string;
}

export interface NewYearVerseDraw {
  userId: number;
  name: string;
  profileImage: string | null;
  drawnAt: string;
  isMe: boolean;
  card: NewYearVerseCard;
}

export interface NewYearVerseAdminCard extends NewYearVerseCard {
  drawnBy: { userId: number; name: string; drawnAt: string } | null;
}

export interface NewYearVerseState {
  active: boolean;
  autoPopup?: boolean;
  done?: boolean;
  total?: number;
  drawnCount?: number;
  isAdmin?: boolean;
  choices?: number[];
  mine?: { userId: number; drawnAt: string; card: NewYearVerseCard } | null;
  others?: NewYearVerseDraw[];
  allCards?: NewYearVerseAdminCard[];
}

export interface SurveyConfig {
  key: string;
  title: string;
  body: string;
  yesLabel: string;
  noLabel: string;
  memoPrompt?: string;
}

export interface ActiveSurveyResponse {
  active: boolean;
  survey: SurveyConfig | null;
}

export interface SurveyResultsResponse {
  survey: SurveyConfig | null;
  responses: {
    userId: number;
    name: string;
    answer: 'yes' | 'no';
    memo: string;
    createdAt: string;
  }[];
  pendingUsers: {
    id: number;
    name: string;
  }[];
}

export const api = {
  getMe: () => request<User>('/auth/me', { skipAuthRedirect: true }),
  submitIntro: (intro: string) =>
    request<{ ok: boolean; intro: string }>('/auth/intro', { method: 'POST', body: JSON.stringify({ intro }) }),
  logout: () => request<{ ok: boolean }>('/auth/logout', { method: 'POST' }),

  getMedia: (cursor?: string | null, sort?: string, limit?: number) => {
    const params = new URLSearchParams();
    if (cursor) params.set('cursor', cursor);
    if (sort) params.set('sort', sort);
    if (limit) params.set('limit', String(limit));
    const qs = params.toString();
    return request<{ items: MediaItem[]; nextCursor: string | null }>(
      `/media${qs ? `?${qs}` : ''}`,
    );
  },
  // 날짜 점프 후 위로: after('createdAt|id')보다 최근 것 (최신순으로 옴)
  getMediaNewer: (after: string) =>
    request<{ items: MediaItem[]; prevCursor: string | null }>(`/media?${new URLSearchParams({ after, sort: 'recent' })}`),
  getVideoFeed: (cursor?: string | null) => {
    const params = new URLSearchParams();
    if (cursor) params.set('cursor', cursor);
    const qs = params.toString();
    return request<{ items: MediaItem[]; nextCursor: string | null }>(
      `/media/videos${qs ? `?${qs}` : ''}`,
    );
  },

  getMediaDetail: (id: number) => request<MediaItem>(`/media/${id}`),

  // ── 설이 키우기 ──────────────────────────────────────────────────────────
  getGameSave: () => request<{ save: any | null }>('/game/save'),
  putGameSave: (body: any) => request<{ ok: boolean }>('/game/save', { method: 'PUT', body: JSON.stringify(body) }),
  resetGameSave: () => request<{ ok: boolean }>('/game/save', { method: 'DELETE' }),
  getGameLeaderboard: () => request<{ album: any[]; score: any[]; streak: any[] }>('/game/leaderboard'),
  getGameDay: (day: number) => request<{
    day: number; date: string; total: number;
    slots: Record<string, { id: number; filename: string; type: string; createdAt: string }[]>;
    event: { id: number; title: string; color: string; dayIndex: number; startDate: string; endDate: string } | null;
  }>(`/game/day/${day}`),
  getGameTimeline: () => request<{ birth: string; totalDays: number; days: Record<string, { n: number; v: number }>; events: any[] }>('/game/timeline'),
  getMediaDates: () => request<{ days: string[]; version: string }>('/media/dates'),
  getMediaVersion: () => request<{ version: string }>('/media/version'),

  uploadFile: async (
    file: File,
    onProgress?: (pct: number) => void,
    options?: { hash?: string; resume?: { uploadId?: string; relay?: UploadRelay; completed: Set<number> } },
  ): Promise<{ ok: boolean; filename?: string; duplicate?: boolean; shared?: boolean }> => {
    const CHUNK_THRESHOLD = 1024 * 1024; // 1MB 초과는 조각 분할·병렬 업로드(중계를 쓰면 조각이 여러 갈래로 빨리 간다)
    const CHUNK_SIZE = file.size <= 64 * 1024 * 1024 ? 512 * 1024 : file.size <= 1024 * 1024 * 1024 ? 1024 * 1024 : 2 * 1024 * 1024;
    const CHUNK_CONCURRENCY = 3;
    const CHUNK_MAX_ATTEMPTS = 4;
    const XHR_TIMEOUT_MS = 90_000;

    const sendXhr = (
      method: string,
      url: string,
      body: FormData | Blob,
      contentType?: string,
      onChunkProgress?: (loaded: number, total: number) => void,
    ): Promise<{ status: number; text: string }> => {
      const attempt = () => new Promise<{ status: number; text: string }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(method, url);
        xhr.withCredentials = true;
        xhr.timeout = XHR_TIMEOUT_MS;
        xhr.setRequestHeader('X-App-Mode', IS_PWA ? 'pwa' : 'browser');
        if (contentType) xhr.setRequestHeader('Content-Type', contentType);
        xhr.upload.onprogress = (e) => {
          if (onChunkProgress) onChunkProgress(e.loaded, e.lengthComputable ? e.total : (body instanceof Blob ? body.size : 0));
        };
        xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
        xhr.onerror = () => reject(Object.assign(new Error('네트워크 오류'), { status: 0 }));
        xhr.ontimeout = () => reject(Object.assign(new Error('시간 초과'), { status: 408 }));
        xhr.onabort = () => reject(Object.assign(new Error('업로드 중단됨'), { status: 0 }));
        xhr.send(body);
      });

      return attempt().then(async (res) => {
        if (res.status === 401) {
          const refreshed = await refreshSession();
          if (refreshed === 'ok') return attempt();
        }
        return res;
      });
    };

    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

    // 소용량 파일(<= 8MB): 기존 단일 업로드 + 401 자동 갱신 + 90초 타임아웃
    if (file.size <= CHUNK_THRESHOLD) {
      const formData = new FormData();
      formData.append('file', file);
      const res = await sendXhr(
        'POST',
        `${BASE}/media/upload`,
        formData,
        undefined,
        (loaded, total) => { if (total > 0 && onProgress) onProgress(Math.min(99, Math.round((loaded / total) * 100))); },
      );
      if (res.status >= 200 && res.status < 300) return JSON.parse(res.text);
      const msg = res.status === 401 ? '인증 만료' : `HTTP ${res.status}`;
      throw Object.assign(new Error(msg), { status: res.status });
    }

    // 대용량 파일(> 8MB): 4MB 청크 분할 + 3개 병렬 + 청크별 백오프 재시도 + 이어올리기
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    const resume = options?.resume ?? { completed: new Set<number>() };

    if (!resume.uploadId) {
      const init = await request<{ ok: boolean; uploadId?: string; duplicate?: boolean; shared?: boolean; relay?: UploadRelay }>('/media/upload/init', {
        method: 'POST',
        body: JSON.stringify({
          filename: file.name,
          mimeType: file.type,
          size: file.size,
          totalChunks,
          chunkSize: CHUNK_SIZE,
          hash: options?.hash,
        }),
      });
      if (init.duplicate) return { ok: true, duplicate: true, shared: init.shared };
      if (!init.uploadId) throw new Error('업로드 초기화 실패');
      resume.uploadId = init.uploadId;
      resume.relay = init.relay && (await shouldUseRelay(init.relay.base)) ? init.relay : undefined;
      resume.completed.clear();
    }

    const uploadId = resume.uploadId;
    const relay = resume.relay;   // 있으면 조각을 중계 주소로(한국 밖). 없으면 직통.
    const chunkLoaded = new Float64Array(totalChunks);
    for (const idx of resume.completed) {
      const start = idx * CHUNK_SIZE;
      chunkLoaded[idx] = Math.min(CHUNK_SIZE, file.size - start);
    }
    const emitProgress = () => {
      if (!onProgress) return;
      let sum = 0;
      for (let i = 0; i < totalChunks; i++) sum += chunkLoaded[i];
      onProgress(Math.min(99, Math.round((sum / file.size) * 100)));
    };
    emitProgress();

    const pendingIndices: number[] = [];
    for (let i = 0; i < totalChunks; i++) {
      if (!resume.completed.has(i)) pendingIndices.push(i);
    }

    let cursor = 0;
    let firstError: Error | null = null;

    const uploadOneChunk = async (idx: number) => {
      const start = idx * CHUNK_SIZE;
      const end = Math.min(file.size, start + CHUNK_SIZE);
      const blob = file.slice(start, end);
      const expected = end - start;

      for (let attempt = 0; attempt < CHUNK_MAX_ATTEMPTS; attempt++) {
        if (firstError) return;
        try {
          const res = relay
            ? await putChunkViaRelay(relay, `${BASE}/media/upload/chunk/${uploadId}/${idx}`, blob, (loaded) => { chunkLoaded[idx] = Math.min(expected, loaded); emitProgress(); })
            : await sendXhr(
            'PUT',
            `${BASE}/media/upload/chunk/${uploadId}/${idx}`,
            blob,
            'application/octet-stream',
            (loaded) => {
              chunkLoaded[idx] = Math.min(expected, loaded);
              emitProgress();
            },
          );
          if (res.status >= 200 && res.status < 300) {
            chunkLoaded[idx] = expected;
            resume.completed.add(idx);
            emitProgress();
            return;
          }
          if (res.status === 404) {
            resume.uploadId = undefined;
            resume.completed.clear();
            throw Object.assign(new Error('세션 만료'), { status: 404, fatal: true });
          }
          if (res.status === 401 || res.status === 403) {
            throw Object.assign(new Error('인증 만료'), { status: res.status, fatal: true });
          }
          throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
        } catch (err: any) {
          chunkLoaded[idx] = 0;
          emitProgress();
          if (err?.fatal || attempt === CHUNK_MAX_ATTEMPTS - 1) {
            // 중계로 안 되면 다음 시도는 직통으로(받은 조각은 그대로 이어 쓴다)
            if (relay) { relayUse.set(relay.base, { at: Date.now(), use: false }); resume.relay = undefined; }
            throw err;
          }
          await sleep(1000 * Math.pow(2.5, attempt));
        }
      }
    };

    const workers = Array.from({ length: Math.min(relay ? Math.max(8, CHUNK_CONCURRENCY) : CHUNK_CONCURRENCY, pendingIndices.length) }, async () => {
      while (!firstError) {
        const nextPos = cursor++;
        if (nextPos >= pendingIndices.length) return;
        try {
          await uploadOneChunk(pendingIndices[nextPos]);
        } catch (err: any) {
          if (!firstError) firstError = err instanceof Error ? err : new Error(String(err));
          return;
        }
      }
    });
    await Promise.all(workers);
    if (firstError) throw firstError;

    try {
      const done = await request<{ ok: boolean; filename?: string; duplicate?: boolean; shared?: boolean }>(`/media/upload/complete/${uploadId}`, {
        method: 'POST',
      });
      resume.uploadId = undefined;
      resume.completed.clear();
      return done;
    } catch (err: any) {
      if (String(err?.message || '').includes('not found')) {
        resume.uploadId = undefined;
        resume.completed.clear();
      }
      throw err;
    }
  },

  checkDuplicate: (hash: string) =>
    // shared: 땅콩패밀리에 이미 있는 원본이라 서버가 파일 없이 여기에 공유로 걸었다
    request<{ duplicate: boolean; shared?: boolean; existingId: number | null }>('/media/check-duplicate', {
      method: 'POST',
      body: JSON.stringify({ hash }),
    }),

  hashFile: async (file: File): Promise<string> => {
    // 청크 단위로 해시 계산 (대용량 파일 메모리 절약)
    const CHUNK = 4 * 1024 * 1024; // 4MB
    if (file.size <= CHUNK) {
      const buffer = await file.arrayBuffer();
      const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
      return Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
    }
    // 큰 파일: 첫 4MB + 마지막 4MB + 파일 크기로 빠른 해시
    const head = await file.slice(0, CHUNK).arrayBuffer();
    const tail = await file.slice(-CHUNK).arrayBuffer();
    const sizeBuf = new ArrayBuffer(8);
    new DataView(sizeBuf).setFloat64(0, file.size);
    const combined = new Uint8Array(head.byteLength + tail.byteLength + 8);
    combined.set(new Uint8Array(head), 0);
    combined.set(new Uint8Array(tail), head.byteLength);
    combined.set(new Uint8Array(sizeBuf), head.byteLength + tail.byteLength);
    const hashBuffer = await crypto.subtle.digest('SHA-256', combined);
    return Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
  },

  getProcessingStatus: () => request<{
    current: { filename: string; originalName: string; startedAt: number } | null;
    queue: { filename: string; originalName: string }[];
    recentResults: { filename: string; originalName: string; status: 'done' | 'error'; error?: string; elapsed: number }[];
  }>('/media/processing'),

  updateMediaDate: (id: number, createdAt: string) =>
    request<{ ok: boolean; createdAt: string }>(`/media/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ createdAt }),
    }),

  deleteMedia: (id: number) => request<{ ok: boolean }>(`/media/${id}`, { method: 'DELETE' }),

  // 갤러리 이벤트 자막
  getGalleryEvents: () => request<GalleryEvent[]>('/gallery-events'),
  // 타임라인: 설이가 태어난 날부터 지금까지 달별 큰 일
  getTimeline: () => request<Timeline>('/timeline'),
  createGalleryEvent: (e: GalleryEventInput) => request<GalleryEvent>('/gallery-events', { method: 'POST', body: JSON.stringify(e) }),
  updateGalleryEvent: (id: number, e: GalleryEventInput) => request<GalleryEvent>(`/gallery-events/${id}`, { method: 'PATCH', body: JSON.stringify(e) }),
  deleteGalleryEvent: (id: number) => request<{ ok: boolean }>(`/gallery-events/${id}`, { method: 'DELETE' }),
  applyEventToFamily: (id: number) => request<{ ok: boolean }>(`/gallery-events/${id}/apply-to-family`, { method: 'POST' }),

  recordView: (id: number) => request<{ ok: boolean }>(`/media/${id}/view`, { method: 'POST' }),

  toggleLike: (id: number) => request<{ liked: boolean }>(`/media/${id}/like`, { method: 'POST' }),
  toggleFavorite: (id: number) => request<{ favorited: boolean }>(`/media/${id}/favorite`, { method: 'POST' }),
  recordShare: (id: number) => request<{ ok: boolean }>(`/media/${id}/share`, { method: 'POST' }),

  getComments: (id: number) => request<Comment[]>(`/media/${id}/comments`),

  addComment: (id: number, content: string, parentId?: number) =>
    request<Comment>(`/media/${id}/comments`, {
      method: 'POST',
      body: JSON.stringify({ content, parentId }),
    }),

  editComment: (id: number, content: string) =>
    request<Comment>(`/comments/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ content }),
    }),

  deleteComment: (id: number) =>
    request<{ ok: boolean }>(`/comments/${id}`, { method: 'DELETE' }),

  // 가족 앱 공유 범위 (master 전용). 이 앱의 사진도 원본은 가족 앱에 있어서,
  // 여기서 바로 땅땅&콩콩·Peanut World 노출을 켜고 끌 수 있다.
  getFamilyScope: (id: number) =>
    request<{ linked: boolean; familyMediaId?: number; shared: boolean; externalShared: boolean }>(`/media/${id}/family-scope`),
  setFamilyScope: (id: number, patch: { shared?: boolean; externalShared?: boolean }) =>
    request<{ ok: boolean; shared: boolean; externalShared: boolean }>(`/media/${id}/family-scope`, { method: 'POST', body: JSON.stringify(patch) }),

  getUsers: () => request<User[]>('/users'),
  getPendingCount: () => request<{ count: number }>('/users/pending-count'),
  decideUser: (id: number, status: 'approved' | 'rejected' | 'pending') =>
    request<{ ok: boolean; status: string }>(`/users/${id}/decide`, { method: 'POST', body: JSON.stringify({ status }) }),
  banUser: (id: number, banned: boolean) =>
    request<{ ok: boolean }>(`/users/${id}/ban`, { method: 'POST', body: JSON.stringify({ banned }) }),
  deleteUser: (id: number) => request<{ ok: boolean }>(`/users/${id}`, { method: 'DELETE' }),

  // 사진 한 줄 읽기 전용 (비관리자 포함)
  getMediaCaption: (mediaId: number) => request<{ text: string | null }>(`/media/${mediaId}/caption`),

  // 한 줄 기록 (관리자 전용)
  getMediaNote: (mediaId: number) => request<NoteInfo>(`/notes/media/${mediaId}`),
  saveMediaNote: (mediaId: number, text: string, baseUpdatedAt?: string | null) =>
    request<NoteInfo>(`/notes/media/${mediaId}`, {
      method: 'PUT',
      body: JSON.stringify(baseUpdatedAt === undefined ? { text } : { text, baseUpdatedAt }),
    }),
  getDayNote: (date: string) => request<NoteInfo>(`/notes/day/${encodeURIComponent(date)}`),
  saveDayNote: (date: string, text: string, baseUpdatedAt?: string | null) =>
    request<NoteInfo>(`/notes/day/${encodeURIComponent(date)}`, {
      method: 'PUT',
      body: JSON.stringify(baseUpdatedAt === undefined ? { text } : { text, baseUpdatedAt }),
    }),
  getDayNotes: (dates: string[]) => {
    if (dates.length === 0) return Promise.resolve({ notes: {} as Record<string, NoteInfo> });
    return request<{ notes: Record<string, NoteInfo> }>(`/notes/days?dates=${encodeURIComponent(dates.join(','))}`);
  },
  getNoteHistory: (params: { kind: 'media'; id: number } | { kind: 'day'; date: string }) => {
    const qs = new URLSearchParams({ kind: params.kind });
    if (params.kind === 'media') qs.set('id', String(params.id));
    else qs.set('date', params.date);
    return request<{ items: NoteRevision[] }>(`/notes/history?${qs}`);
  },
  resolveNotePhotos: (keys: string[]) => {
    if (keys.length === 0) return Promise.resolve({ map: {} as Record<string, ResolvedNoteMedia | null> });
    return request<{ map: Record<string, ResolvedNoteMedia | null> }>('/notes/resolve', {
      method: 'POST',
      body: JSON.stringify({ keys }),
    });
  },
  getDayNotePhotos: (date: string) =>
    request<{ items: DayNotePhoto[] }>(`/notes/day/${encodeURIComponent(date)}/photos`),

  // w: 640 | 1280 → 서버가 원본에서 파생본을 만들어 캐시해 돌려준다. 생략하면 기존 300px.
  thumbUrl: (id: number, v?: string, w?: 640 | 1280 | 2048) => {
    const q = new URLSearchParams({ cv: MEDIA_CV });
    if (v) q.set('v', v);
    if (w) q.set('w', String(w));
    return `${BASE}/media/${id}/thumb?${q}`;
  },
  // 짱짱월드컵 (한시 기능)
  getWorldcup: () => request<WorldcupState>('/worldcup'),
  submitWorldcup: (r: { first: number; second: number; thirds: number[] }) =>
    request<WorldcupState>('/worldcup', { method: 'POST', body: JSON.stringify(r) }),

  // 2027 송구영신 말씀뽑기
  getNewYearVerse: () => request<NewYearVerseState>('/newyear-verse'),
  drawNewYearVerse: (cardId?: number) =>
    request<NewYearVerseState>('/newyear-verse/draw', { method: 'POST', body: JSON.stringify(cardId !== undefined ? { cardId } : {}) }),
  newYearVerseImageUrl: (cardId: number, download = false, v?: string) => {
    const qs = new URLSearchParams();
    if (download) qs.set('download', '1');
    if (v) qs.set('v', v);
    const s = qs.toString();
    return `${BASE}/newyear-verse/image/${cardId}${s ? `?${s}` : ''}`;
  },

  // 일회성 사용자 확인 설문
  getActiveSurvey: () => request<ActiveSurveyResponse>('/survey/active'),
  respondSurvey: (payload: { key: string; answer: 'yes' | 'no'; memo?: string }) =>
    request<{ ok: boolean }>('/survey/respond', { method: 'POST', body: JSON.stringify(payload) }),
  getSurveyResults: () => request<SurveyResultsResponse>('/survey/results'),

  fileUrl: (id: number, v?: string) => `${BASE}/media/${id}/file?cv=${MEDIA_CV}${v ? `&v=${v}` : ''}`,
  hlsUrl: (id: number) => `${BASE}/media/${id}/hls/playlist.m3u8`,
  /** hls.js가 직접 받는 재생목록·조각이 401을 받았을 때 세션을 이어 붙인다. */
  refreshMediaSession: async () => (await refreshSession()) === 'ok',
  downloadUrl: (id: number) => `${BASE}/media/${id}/download`,
};
