import { useState, useEffect, useCallback } from 'react';
import { api, type User, type SurveyResultsResponse } from '../api';
import { showToast } from '../components/ui/Toast';
import styles from './Admin.module.css';

interface AdminUser {
  id: number;
  name: string;
  profileImage: string | null;
  role: string;
  status?: 'approved' | 'pending' | 'rejected';
  intro?: string;
  requestedAt?: string | null;
  decidedAt?: string | null;
  provider: string;
  createdAt: string;
  banned: number;
  uploadCount: number;
  viewCount: number;
  downloadCount: number;
  likeCount: number;
  commentCount: number;
}

interface Props {
  user: User;
  onBack: () => void;
}

export default function Admin({ user, onBack }: Props) {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [surveyResults, setSurveyResults] = useState<SurveyResultsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const loadUsers = useCallback(() => {
    setLoading(true);
    setLoadError(false);
    Promise.all([
      api.getUsers(),
      api.getSurveyResults().catch(() => null),
    ])
      .then(([data, survey]) => {
        setUsers(data as unknown as AdminUser[]);
        setSurveyResults(survey);
        setLoadError(false);
      })
      .catch(() => {
        setLoadError(true);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  const handleDecide = useCallback(async (id: number, status: 'approved' | 'rejected') => {
    try {
      await api.decideUser(id, status);
      setUsers(prev => prev.map(u => u.id === id ? { ...u, status } : u));
      showToast(status === 'approved' ? '승인했어요' : '거절했어요', 'info');
    } catch {
      showToast('처리하지 못했어요');
    }
  }, []);

  const handleBan = useCallback(async (id: number, banned: boolean) => {
    try {
      await api.banUser(id, banned);
      setUsers(prev => prev.map(u => u.id === id ? { ...u, banned: banned ? 1 : 0 } : u));
    } catch {
      showToast(banned ? '차단하지 못했어요' : '차단을 해제하지 못했어요');
    }
  }, []);

  const handleDelete = useCallback(async (id: number, name: string) => {
    if (!confirm(`'${name}' 사용자를 삭제할까요? 업로드한 미디어는 유지됩니다.`)) return;
    try {
      await api.deleteUser(id);
      setUsers(prev => prev.filter(u => u.id !== id));
    } catch {
      showToast('사용자를 삭제하지 못했어요');
    }
  }, []);

  if (user.role !== 'master') return null;

  return (
    <div className={styles.layout}>
      <header className={styles.header}>
        <button className={styles.backBtn} onClick={onBack}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <path d="M19 12H5M12 19l-7-7 7-7" />
          </svg>
        </button>
        <h1>사용자 관리</h1>
      </header>

      <main className={styles.main}>
        {loading ? (
          <div className={styles.loading}>불러오는 중...</div>
        ) : loadError ? (
          <div className="app-error-state" role="alert">
            <div className="app-error-icon" aria-hidden="true">
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            </div>
            <p className="app-error-title">불러오지 못했어요</p>
            <p className="app-error-desc">잠시 후 다시 시도해 주세요</p>
            <button type="button" className="app-error-retry" onClick={loadUsers}>다시 시도</button>
          </div>
        ) : (
          <div className={styles.userList}>
            {surveyResults?.survey && (() => {
              const yesList = surveyResults.responses.filter(r => r.answer === 'yes');
              const noList = surveyResults.responses.filter(r => r.answer === 'no');
              const pending = surveyResults.pendingUsers;
              return (
                <div className={styles.surveyCard}>
                  <div className={styles.surveyHeader}>
                    <span className={styles.surveyBadge}>설문</span>
                    <span className={styles.surveyTitle}>{surveyResults.survey.title}</span>
                  </div>
                  <div className={styles.surveySummary}>
                    <span className={styles.surveyChipYes}>알아요 {yesList.length}</span>
                    <span className={styles.surveyChipNo}>몰라요 {noList.length}</span>
                    <span className={styles.surveyChipPending}>미응답 {pending.length}</span>
                  </div>
                  {yesList.length > 0 && (
                    <div className={styles.surveyYesList}>
                      {yesList.map(r => (
                        <div key={r.userId} className={styles.surveyYesItem}>
                          <div className={styles.surveyYesTop}>
                            <strong>{r.name}</strong>
                            <span className={styles.surveyTime}>{r.createdAt.slice(5, 16).replace(' ', ' ')}</span>
                          </div>
                          {r.memo && <div className={styles.surveyMemo}>“{r.memo}”</div>}
                        </div>
                      ))}
                    </div>
                  )}
                  {noList.length > 0 && (
                    <div className={styles.surveyNamesRow}>
                      <span className={styles.surveyNamesLabel}>몰라요:</span>{' '}
                      {noList.map(r => r.name).join(', ')}
                    </div>
                  )}
                  {pending.length > 0 && (
                    <div className={styles.surveyNamesRow}>
                      <span className={styles.surveyNamesLabel}>미응답:</span>{' '}
                      {pending.map(u => u.name).join(', ')}
                    </div>
                  )}
                </div>
              );
            })()}
            {users.map(u => (
              <div key={u.id} className={`${styles.userCard} ${u.banned ? styles.banned : ''} ${u.status === 'pending' ? styles.pending : ''}`}>
                <div className={styles.userTop}>
                  <div className={styles.userAvatar}>
                    {u.profileImage
                      ? <img src={u.profileImage} alt="" />
                      : <span>{u.name[0]}</span>
                    }
                  </div>
                  <div className={styles.userInfo}>
                    <div className={styles.userName}>
                      {u.name}
                      {u.role === 'master' && <span className={styles.badge}>관리자</span>}
                      {u.status === 'pending' && <span className={styles.badgePending}>승인 대기</span>}
                      {u.status === 'rejected' && <span className={styles.badgeBan}>거절됨</span>}
                      {u.banned ? <span className={styles.badgeBan}>차단됨</span> : null}
                    </div>
                    <div className={styles.userMeta}>
                      {u.provider === 'kakao' ? '카카오' : '네이버'} · 가입 {u.createdAt.slice(2, 10).replace(/-/g, '.')}
                    </div>
                  </div>
                </div>

                {u.intro && <div className={styles.introText}>“{u.intro}”</div>}

                <div className={styles.stats}>
                  <div className={styles.stat}>
                    <span className={styles.statNum}>{u.uploadCount}</span>
                    <span className={styles.statLabel}>업로드</span>
                  </div>
                  <div className={styles.stat}>
                    <span className={styles.statNum}>{u.viewCount}</span>
                    <span className={styles.statLabel}>조회</span>
                  </div>
                  <div className={styles.stat}>
                    <span className={styles.statNum}>{u.downloadCount}</span>
                    <span className={styles.statLabel}>다운로드</span>
                  </div>
                  <div className={styles.stat}>
                    <span className={styles.statNum}>{u.likeCount}</span>
                    <span className={styles.statLabel}>좋아요</span>
                  </div>
                  <div className={styles.stat}>
                    <span className={styles.statNum}>{u.commentCount}</span>
                    <span className={styles.statLabel}>댓글</span>
                  </div>
                </div>

                {u.role !== 'master' && (
                  <div className={styles.actions}>
                    {u.status === 'pending' ? (
                      <>
                        <button className={styles.approveBtn} onClick={() => void handleDecide(u.id, 'approved')}>
                          승인
                        </button>
                        <button className={styles.rejectBtn} onClick={() => void handleDecide(u.id, 'rejected')}>
                          거절
                        </button>
                      </>
                    ) : u.status === 'rejected' ? (
                      <button className={styles.approveBtn} onClick={() => void handleDecide(u.id, 'approved')}>
                        승인
                      </button>
                    ) : (
                      <button
                        className={u.banned ? styles.unbanBtn : styles.banBtn}
                        onClick={() => handleBan(u.id, !u.banned)}
                      >
                        {u.banned ? '차단 해제' : '차단'}
                      </button>
                    )}
                    <button className={styles.deleteBtn} onClick={() => handleDelete(u.id, u.name)}>
                      삭제
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
