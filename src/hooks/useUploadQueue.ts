import { useState, useCallback, useRef, useEffect } from 'react';
import { api } from '../api';

export interface UploadFile {
  uid: number;
  file: File;
  progress: number;
  status: 'pending' | 'hashing' | 'uploading' | 'done' | 'shared' | 'duplicate' | 'error';
  retryCount: number;
  errorMsg?: string;
}

const CHUNK_THRESHOLD = 4 * 1024 * 1024; // 4MB 초과 대용량은 내부 3병렬 2MB 청크로 단독 실행
const SMALL_CONCURRENCY = 3;             // 4MB 이하 사진은 최대 3장 동시 업로드
const MAX_RETRIES = 3;
const RETRY_DELAYS_MS = [1500, 4000, 8000];

export function useUploadQueue(onUploaded: () => void) {
  const [files, setFiles] = useState<UploadFile[]>([]);
  const filesRef = useRef<UploadFile[]>([]);
  filesRef.current = files;

  const nextUidRef = useRef(1);
  const inFlightRef = useRef<Set<number>>(new Set());
  const activeSmallRef = useRef(0);
  const activeLargeRef = useRef(0);
  const resumeMapRef = useRef<Map<number, { uploadId?: string; completed: Set<number> }>>(new Map());
  const retryTimersRef = useRef<Set<number>>(new Set());
  const onUploadedRef = useRef(onUploaded);
  onUploadedRef.current = onUploaded;

  const [nudge, setNudge] = useState(0);

  const patchByUid = useCallback((uid: number, updater: (f: UploadFile) => UploadFile) => {
    setFiles(prev => prev.map(f => (f.uid === uid ? updater(f) : f)));
  }, []);

  const addFiles = useCallback((newFiles: FileList | File[]) => {
    const mediaExts = /\.(jpe?g|png|gif|webp|heic|heif|bmp|tiff?|mp4|mov|avi|mkv|webm|3gp|m4v)$/i;
    const items = Array.from(newFiles)
      .filter(f => f.type.startsWith('image/') || f.type.startsWith('video/') || mediaExts.test(f.name))
      .map(file => ({
        uid: nextUidRef.current++,
        file,
        progress: 0,
        status: 'pending' as const,
        retryCount: 0,
      }));
    if (items.length === 0) return;
    setFiles(prev => [...prev, ...items]);
    setNudge(n => n + 1);
  }, []);

  const runItem = useCallback((item: UploadFile) => {
    const { uid, file } = item;
    const isLarge = file.size > CHUNK_THRESHOLD;
    inFlightRef.current.add(uid);
    if (isLarge) activeLargeRef.current++;
    else activeSmallRef.current++;

    patchByUid(uid, f => ({ ...f, status: 'hashing', errorMsg: undefined }));

    let resume = resumeMapRef.current.get(uid);
    if (!resume) {
      resume = { completed: new Set<number>() };
      resumeMapRef.current.set(uid, resume);
    }

    api.hashFile(file)
      .then(async (hash) => {
        // 1. 서버 중복 확인
        const check = await api.checkDuplicate(hash);
        // 땅콩패밀리에 이미 있는 원본(개인공간 사진 등)이면 서버가 파일 없이 공유로 걸었다
        if (check.shared) {
          resumeMapRef.current.delete(uid);
          patchByUid(uid, f => ({ ...f, status: 'shared', progress: 100 }));
          onUploadedRef.current();
          return;
        }
        if (check.duplicate) {
          resumeMapRef.current.delete(uid);
          patchByUid(uid, f => ({ ...f, status: 'duplicate', progress: 100 }));
          return;
        }

        // 2. 중복 아니면 업로드 (8MB 초과 시 4MB 청크 3병렬 + 이어올리기)
        patchByUid(uid, f => ({ ...f, status: 'uploading' }));

        const res = await api.uploadFile(
          file,
          (pct) => { patchByUid(uid, f => (f.progress === pct ? f : { ...f, progress: pct })); },
          { hash, resume },
        );

        resumeMapRef.current.delete(uid);
        if (res.shared) {
          patchByUid(uid, f => ({ ...f, status: 'shared', progress: 100 }));
          onUploadedRef.current();
        } else if (res.duplicate) {
          patchByUid(uid, f => ({ ...f, status: 'duplicate', progress: 100 }));
        } else {
          patchByUid(uid, f => ({ ...f, status: 'done', progress: 100 }));
          onUploadedRef.current();
        }
      })
      .catch((err: any) => {
        const msg = err instanceof Error ? err.message : '업로드 실패';
        const cur = filesRef.current.find(f => f.uid === uid);
        const retries = cur?.retryCount ?? item.retryCount;

        if (retries < MAX_RETRIES) {
          const delay = RETRY_DELAYS_MS[retries] ?? 8000;
          const timer = window.setTimeout(() => {
            retryTimersRef.current.delete(timer);
            patchByUid(uid, f => ({
              ...f,
              status: 'pending',
              progress: isLarge ? f.progress : 0,
              retryCount: f.retryCount + 1,
              errorMsg: undefined,
            }));
            setNudge(n => n + 1);
          }, delay);
          retryTimersRef.current.add(timer);
        } else {
          patchByUid(uid, f => ({ ...f, status: 'error', errorMsg: msg }));
        }
      })
      .finally(() => {
        inFlightRef.current.delete(uid);
        if (isLarge) activeLargeRef.current = Math.max(0, activeLargeRef.current - 1);
        else activeSmallRef.current = Math.max(0, activeSmallRef.current - 1);
        setNudge(n => n + 1);
      });
  }, [patchByUid]);

  // 병렬 스케줄러: 소용량(<=8MB) 최대 3장 동시, 대용량(>8MB)은 3청크 병렬로 단독 실행
  useEffect(() => {
    if (activeLargeRef.current > 0) return;

    const pending = files.filter(f => f.status === 'pending' && !inFlightRef.current.has(f.uid));
    if (pending.length === 0) return;

    const smallPending = pending.filter(f => f.file.size <= CHUNK_THRESHOLD);
    if (smallPending.length > 0) {
      const slots = Math.max(0, SMALL_CONCURRENCY - activeSmallRef.current);
      for (const item of smallPending.slice(0, slots)) {
        runItem(item);
      }
      return;
    }

    if (activeSmallRef.current === 0) {
      const nextLarge = pending.find(f => f.file.size > CHUNK_THRESHOLD);
      if (nextLarge) runItem(nextLarge);
    }
  }, [files, nudge, runItem]);

  useEffect(() => {
    const timers = retryTimersRef.current;
    return () => { timers.forEach(t => clearTimeout(t)); timers.clear(); };
  }, []);

  const activeCount = files.filter(f => f.status === 'uploading' || f.status === 'pending' || f.status === 'hashing').length;

  // beforeunload 경고
  useEffect(() => {
    if (activeCount === 0) return;
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [activeCount]);

  // 모바일 화면 꺼짐으로 XHR 소켓이 끊기는 것을 방지 (Screen Wake Lock)
  useEffect(() => {
    if (activeCount === 0) return;
    const wl = (navigator as any).wakeLock;
    if (!wl?.request) return;
    let sentinel: any = null;
    let cancelled = false;
    const acquire = async () => {
      if (cancelled || document.visibilityState !== 'visible') return;
      try { sentinel = await wl.request('screen'); } catch {}
    };
    acquire();
    const onVis = () => { if (document.visibilityState === 'visible') acquire(); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVis);
      try { sentinel?.release?.(); } catch {}
    };
  }, [activeCount > 0]);

  const retryFile = useCallback((index: number) => {
    setFiles(prev => prev.map((f, i) =>
      i === index && f.status === 'error'
        ? { ...f, status: 'pending' as const, progress: f.file.size > CHUNK_THRESHOLD ? f.progress : 0, retryCount: 0, errorMsg: undefined }
        : f
    ));
    setNudge(n => n + 1);
  }, []);

  const retryAllFailed = useCallback(() => {
    setFiles(prev => prev.map(f =>
      f.status === 'error'
        ? { ...f, status: 'pending' as const, progress: f.file.size > CHUNK_THRESHOLD ? f.progress : 0, retryCount: 0, errorMsg: undefined }
        : f
    ));
    setNudge(n => n + 1);
  }, []);

  const clearDone = useCallback(() => {
    setFiles(prev => {
      for (const f of prev) {
        if (f.status === 'done' || f.status === 'shared' || f.status === 'error' || f.status === 'duplicate') {
          resumeMapRef.current.delete(f.uid);
        }
      }
      return prev.filter(f => f.status !== 'done' && f.status !== 'shared' && f.status !== 'error' && f.status !== 'duplicate');
    });
  }, []);

  const doneCount = files.filter(f => f.status === 'done' || f.status === 'shared').length;
  const dupCount = files.filter(f => f.status === 'duplicate').length;
  const totalCount = files.length;
  const currentFile = files.find(f => f.status === 'uploading');

  return { files, addFiles, clearDone, retryFile, retryAllFailed, doneCount, dupCount, totalCount, activeCount, currentFile };
}
