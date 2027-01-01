import { lazy, Suspense } from 'react';
import { Routes, Route, Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from './hooks/useAuth';
import Gallery from './pages/Gallery';
import { ToastHost } from './components/ui/Toast';

const Login = lazy(() => import('./pages/Login'));
const Pending = lazy(() => import('./pages/Pending'));

// 게임은 갤러리만 쓰는 사람이 번들을 안 받게 분리한다.
const Game = lazy(() => import('./pages/Game'));
// 하루 이야기 전체화면은 관리자만 쓰므로 별도 청크 — 비관리자는 내려받지도 않는다.
const DayStory = lazy(() => import('./pages/DayStory'));
const Timeline = lazy(() => import('./pages/Timeline'));

// 패밀리앱(콩땅 탭, ?from=family)에서 들어왔는지 1회 캡처 — 라우팅으로 쿼리 사라지기 전에.
try {
  if (new URLSearchParams(window.location.search).get('from') === 'family') {
    sessionStorage.setItem('peanut_from_family', '1');
  }
} catch { /* sessionStorage 불가 환경 무시 */ }

export default function App() {
  const { user, loading, authError, retrying, retry, refresh, logout } = useAuth();

  if (loading) {
    return (
      <>
        <ToastHost />
        <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', height: '100vh', gap: 16 }}>
          <img src="/땅땅로고.png" alt="로딩" style={{ width: 72, animation: 'logoSpin 1.2s cubic-bezier(0.34, 1.56, 0.64, 1) infinite' }} />
          <span style={{ fontFamily: 'var(--font-display)', fontSize: 18, color: 'var(--color-primary)', opacity: 0.7 }}>불러오는 중...</span>
          <style>{`@keyframes logoSpin { 0%,100% { transform: scale(1) rotate(0deg) } 50% { transform: scale(1.08) rotate(3deg) } }`}</style>
        </div>
      </>
    );
  }

  if (authError === 'banned') {
    return (
      <>
        <ToastHost />
        <div className="app-status-screen">
          <div className="app-status-card">
            <div className="app-status-icon app-status-icon-danger" aria-hidden="true">
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="9.5" />
                <path d="M5.6 5.6 18.4 18.4" />
              </svg>
            </div>
            <h1 className="app-status-title">이용이 제한된 계정이에요</h1>
            <p className="app-status-desc">자세한 내용은 관리자에게 문의해 주세요.</p>
            <button type="button" className="app-status-btn" onClick={logout}>다른 계정으로 로그인</button>
          </div>
        </div>
      </>
    );
  }

  if (authError === 'offline' && !user) {
    return (
      <>
        <ToastHost />
        <div className="app-status-screen">
          <div className="app-status-card">
            <div className="app-status-icon" aria-hidden="true">
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M2 8.82a15 15 0 0 1 4.17-2.65M10.66 5a15 15 0 0 1 11.34 3.82M16.85 11.25a10 10 0 0 1 2.22 1.68M5 12.86a10 10 0 0 1 5.17-2.69M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01" />
                <path d="m2 2 20 20" />
              </svg>
            </div>
            <h1 className="app-status-title">연결할 수 없어요</h1>
            <p className="app-status-desc">네트워크 상태를 확인한 뒤 다시 시도해 주세요.</p>
            <button type="button" className="app-status-btn" onClick={retry} disabled={retrying}>
              {retrying ? '확인 중...' : '다시 시도'}
            </button>
          </div>
        </div>
      </>
    );
  }

  if (user && user.role !== 'master' && user.status && user.status !== 'approved') {
    return (
      <>
        <ToastHost />
        <Suspense fallback={null}>
          <Pending user={user} onRefresh={refresh} onLogout={logout} />
        </Suspense>
      </>
    );
  }

  return (
    <>
      <ToastHost />
      <Routes>
        <Route path="/login" element={user ? <Navigate to="/" replace /> : <Suspense fallback={null}><Login /></Suspense>} />
        <Route path="/game" element={user ? <GameRoute user={user} /> : <Navigate to="/login" replace />} />
        <Route
          path="/story/:date"
          element={
            !user
              ? <Navigate to="/login" replace />
              : user.notesEnabled
                ? <Suspense fallback={null}><DayStory user={user} /></Suspense>
                : <Navigate to="/" replace />
          }
        />
        <Route path="/timeline" element={user ? <Suspense fallback={null}><Timeline /></Suspense> : <Navigate to="/login" replace />} />
        <Route path="/*" element={user ? <Gallery user={user} onLogout={logout} /> : <Navigate to="/login" replace />} />
      </Routes>
    </>
  );
}

function GameRoute({ user }: { user: any }) {
  const nav = useNavigate();
  return (
    <Suspense fallback={null}>
      <Game user={user} onClose={() => (history.state?.idx > 0 ? nav(-1) : nav('/', { replace: true }))} />
    </Suspense>
  );
}
