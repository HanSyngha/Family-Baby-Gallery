import { useEffect, useRef, useState } from 'react';
import { api, type User } from '../api';
import styles from './Pending.module.css';

const PEANUT_WORLD_URL = 'https://syngha.synology.me:4001';

interface Props {
  user: User;
  onRefresh: () => Promise<boolean>;
  onLogout: () => void;
}

export default function Pending({ user, onRefresh, onLogout }: Props) {
  const rejected = user.status === 'rejected';
  const [intro, setIntro] = useState(user.intro || '');
  const [savedIntro, setSavedIntro] = useState(user.intro || '');
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (rejected) return;
    const timer = setInterval(() => { void onRefresh().catch(() => {}); }, 30_000);
    return () => clearInterval(timer);
  }, [rejected, onRefresh]);

  useEffect(() => {
    if (!rejected && !savedIntro) inputRef.current?.focus();
  }, [rejected, savedIntro]);

  const submitIntro = async () => {
    const text = intro.trim();
    if (!text || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.submitIntro(text);
      setSavedIntro(res.intro);
    } catch (e) {
      setError(e instanceof Error ? e.message : '전달하지 못했어요');
    } finally {
      setSaving(false);
    }
  };

  const check = async () => {
    setChecking(true);
    setError(null);
    try {
      const ok = await onRefresh();
      if (!ok) setError('연결할 수 없어요. 잠시 후 다시 시도해 주세요.');
    } finally {
      setTimeout(() => setChecking(false), 600);
    }
  };

  return (
    <div className={styles.container}>
      <div className={styles.card}>
        <div className={`${styles.iconWrap} ${rejected ? styles.iconRejected : ''}`}>
          <img src="/땅땅로고.png" alt="땅콩땅콩" className={styles.logo} />
          {!rejected && <span className={styles.pulse} aria-hidden="true" />}
        </div>

        <h1 className={styles.title}>
          {rejected ? '들어오실 수 없어요' : '관리자 승인을 기다리고 있어요'}
        </h1>

        <div className={styles.who}>
          <div className={styles.avatar}>
            {user.profileImage ? <img src={user.profileImage} alt="" /> : <span>{user.name[0]}</span>}
          </div>
          <span className={styles.whoName}>{user.name}</span>
          <span className={styles.whoLabel}>님으로 로그인됨</span>
        </div>

        <div className={styles.noticeBox}>
          <p className={styles.noticeTitle}>땅콩땅콩은 직계 친척까지 허용된 사이트입니다.</p>
          <p className={styles.noticeDesc}>
            가족 외 지인·친구분들은 피넛월드(Peanut World)를 이용해 주세요.
          </p>
          <a
            href={PEANUT_WORLD_URL}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.pwLink}
          >
            🌱 Peanut World 바로가기 →
          </a>
        </div>

        {rejected ? (
          <p className={styles.desc}>
            이 계정은 땅콩땅콩 접근이 허용되지 않았어요.<br />
            가족인데 잘못 처리됐다면 관리자에게 직접 말씀해 주세요.
          </p>
        ) : (
          <>
            <p className={styles.desc}>
              관리자가 확인해 승인하면 이 화면은 자동으로 넘어갑니다.
            </p>

            {savedIntro ? (
              <div className={styles.introDone}>
                <span className={styles.introDoneLabel}>전달한 소개</span>
                <p>{savedIntro}</p>
                <button type="button" className={styles.introEdit} onClick={() => setSavedIntro('')}>고치기</button>
              </div>
            ) : (
              <div className={styles.introBox}>
                <label htmlFor="relatives-intro" className={styles.introLabel}>
                  직계 친척이시라면 누구신지 한 줄 남겨주세요
                  <span> · 승인이 빨라져요</span>
                </label>
                <textarea
                  id="relatives-intro"
                  ref={inputRef}
                  className={styles.introInput}
                  value={intro}
                  onChange={e => setIntro(e.target.value.slice(0, 200))}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void submitIntro(); }
                  }}
                  placeholder="예) 설이 외할머니 동생이에요"
                  rows={2}
                  maxLength={200}
                />
                <div className={styles.introFoot}>
                  <span className={styles.introCount}>{intro.length}/200</span>
                  <button type="button" className={styles.introSubmit} onClick={() => void submitIntro()} disabled={!intro.trim() || saving}>
                    {saving ? '보내는 중...' : '전달하기'}
                  </button>
                </div>
              </div>
            )}

            {error && <div className={styles.error} role="alert">{error}</div>}

            <button type="button" className={styles.checkBtn} onClick={() => void check()} disabled={checking}>
              {checking ? <span className={styles.spinner} aria-hidden="true" /> : null}
              {checking ? '확인 중...' : '지금 확인해보기'}
            </button>
          </>
        )}

        <button type="button" className={styles.logout} onClick={onLogout}>다른 계정으로 로그인</button>
      </div>
    </div>
  );
}
