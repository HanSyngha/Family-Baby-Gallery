import { lazy, Suspense } from 'react';
import { Routes, Route, Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from './hooks/useAuth';
import Login from './pages/Login';
import Gallery from './pages/Gallery';

// 게임은 갤러리만 쓰는 사람이 번들을 안 받게 분리한다.
const Game = lazy(() => import('./pages/Game'));

// 페밀리앱(콩땅 탭, ?from=family)에서 들어왔는지 1회 캡처 — 라우팅으로 쿼리 사라지기 전에.
try {
  if (new URLSearchParams(window.location.search).get('from') === 'family') {
    sessionStorage.setItem('peanut_from_family', '1');
  }
} catch { /* sessionStorage 불가 환경 무시 */ }

export default function App() {
  const { user, loading, logout } = useAuth();

  if (loading) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', height: '100vh', gap: 16 }}>
        <img src="/땅땅로고.png" alt="로딩" style={{ width: 72, animation: 'logoSpin 1.2s cubic-bezier(0.34, 1.56, 0.64, 1) infinite' }} />
        <span style={{ fontFamily: 'var(--font-display)', fontSize: 18, color: 'var(--color-primary)', opacity: 0.7 }}>불러오는 중...</span>
        <style>{`@keyframes logoSpin { 0%,100% { transform: scale(1) rotate(0deg) } 50% { transform: scale(1.08) rotate(3deg) } }`}</style>
      </div>
    );
  }

  return (
    <Routes>
      <Route path="/login" element={user ? <Navigate to="/" replace /> : <Login />} />
      <Route path="/game" element={user ? <GameRoute user={user} /> : <Navigate to="/login" replace />} />
      <Route path="/*" element={user ? <Gallery user={user} onLogout={logout} /> : <Navigate to="/login" replace />} />
    </Routes>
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
