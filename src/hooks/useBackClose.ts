import { useEffect, useRef } from 'react';

interface PendingUnwind {
  depth: number;
  routeKey: unknown;
}

// 같은 틱에 여러 창이 닫힐 때 각자 history.go를 부르면 지나치게 뒤로 간다.
// 훅 인스턴스별로 걷어낼 depth를 모아 두었다가 다음 틱에 한 번만 실행한다.
const pendingUnwinds = new Map<object, PendingUnwind>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function readOverlay(state: unknown): number {
  const n = (state as { overlay?: unknown } | null)?.overlay;
  return typeof n === 'number' && n > 0 ? n : 0;
}

function readRouteKey(state: unknown): unknown {
  return (state as { key?: unknown } | null)?.key ?? null;
}

function baseState(): Record<string, unknown> {
  return history.state && typeof history.state === 'object'
    ? (history.state as Record<string, unknown>)
    : {};
}

function scheduleFlush() {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (pendingUnwinds.size === 0) return;
    const cur = readOverlay(history.state);
    const curKey = readRouteKey(history.state);
    let min = Infinity;
    for (const entry of pendingUnwinds.values()) {
      if (entry.routeKey === curKey && entry.depth < min) {
        min = entry.depth;
      }
    }
    pendingUnwinds.clear();
    if (cur >= min) {
      history.go(-(cur - min + 1));
    }
  }, 0);
}

/** open이 true인 동안 history에 기록 한 칸을 차지한다. 뒤로가기 → onClose(). UI로 닫으면(open=false) 그 칸을 스스로 걷어낸다. */
export function useBackClose(open: boolean, onClose: () => void, name: string): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const nameRef = useRef(name);
  nameRef.current = name;

  const tokenRef = useRef<object | null>(null);
  if (!tokenRef.current) tokenRef.current = {};

  useEffect(() => {
    if (!open) return;

    const token = tokenRef.current!;
    const cur = readOverlay(history.state);
    const curKey = readRouteKey(history.state);
    let depth = 0;

    // StrictMode 재실행 또는 같은 틱 닫힘→열림: 예약된 걷어내기를 취소하고 기존 칸을 재사용한다.
    const ownPending = pendingUnwinds.get(token);
    if (ownPending) {
      pendingUnwinds.delete(token);
      if (ownPending.routeKey === curKey && cur >= ownPending.depth) {
        depth = ownPending.depth;
      }
    }

    // 다른 창이 같은 틱에 닫히며 새 창이 열리는 전환(예: 메뉴→관리자, 생성폼→상세):
    // 최상단 칸을 이어 써서 예약된 history.go가 새로 열린 창까지 닫지 않게 한다.
    if (!depth && cur > 0 && pendingUnwinds.size > 0) {
      let min = Infinity;
      for (const entry of pendingUnwinds.values()) {
        if (entry.routeKey === curKey && entry.depth < min) {
          min = entry.depth;
        }
      }
      if (min === cur) {
        for (const [k, entry] of pendingUnwinds) {
          if (entry.routeKey === curKey && entry.depth >= cur) {
            pendingUnwinds.delete(k);
          }
        }
        depth = cur;
        history.replaceState({ ...baseState(), modal: nameRef.current, overlay: depth }, '');
      }
    }

    if (!depth) {
      depth = cur + 1;
      history.pushState({ ...baseState(), modal: nameRef.current, overlay: depth }, '');
    }

    const routeKey = readRouteKey(history.state);
    let closedByPop = false;

    const onPop = (e: PopStateEvent) => {
      if (closedByPop) return;
      if (readOverlay(e.state) < depth) {
        closedByPop = true;
        onCloseRef.current();
      }
    };
    window.addEventListener('popstate', onPop);

    return () => {
      window.removeEventListener('popstate', onPop);
      if (closedByPop) return;
      // 이미 다른 경로로 이동했거나 기록이 빠져나간 상태면 걷어내지 않는다.
      if (readRouteKey(history.state) !== routeKey || readOverlay(history.state) < depth) return;
      pendingUnwinds.set(token, { depth, routeKey });
      scheduleFlush();
    };
  }, [open]);
}
