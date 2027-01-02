import { useState, useCallback } from 'react';
import { api, type SurveyConfig } from '../api';
import { showToast } from './ui/Toast';
import styles from './SurveyModal.module.css';

interface Props {
  survey: SurveyConfig;
  onDone: () => void;
}

export default function SurveyModal({ survey, onDone }: Props) {
  const [step, setStep] = useState<'question' | 'memo'>('question');
  const [memo, setMemo] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleYes = useCallback(async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await api.respondSurvey({ key: survey.key, answer: 'yes' });
      setStep('memo');
    } catch {
      showToast('응답을 저장하지 못했어요. 다시 눌러 주세요');
    } finally {
      setSubmitting(false);
    }
  }, [submitting, survey.key]);

  const handleNo = useCallback(async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await api.respondSurvey({ key: survey.key, answer: 'no' });
      showToast('응답해 주셔서 감사합니다', 'info');
      onDone();
    } catch {
      showToast('응답을 저장하지 못했어요. 다시 눌러 주세요');
    } finally {
      setSubmitting(false);
    }
  }, [submitting, survey.key, onDone]);

  const handleSubmitMemo = useCallback(async () => {
    if (submitting) return;
    const trimmed = memo.trim();
    if (!trimmed) {
      showToast('감사합니다', 'info');
      onDone();
      return;
    }
    setSubmitting(true);
    try {
      await api.respondSurvey({ key: survey.key, answer: 'yes', memo: trimmed });
      showToast('감사합니다', 'info');
      onDone();
    } catch {
      showToast('메모를 저장하지 못했어요. 다시 눌러 주세요');
    } finally {
      setSubmitting(false);
    }
  }, [submitting, memo, survey.key, onDone]);

  return (
    <div className={styles.overlay} role="dialog" aria-modal="true" aria-labelledby="survey-modal-title">
      <div className={styles.card}>
        <div className={styles.badge}>확인 요청</div>
        {step === 'question' ? (
          <>
            <h2 id="survey-modal-title" className={styles.title}>{survey.title}</h2>
            <p className={styles.body}>{survey.body}</p>
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={() => void handleYes()}
                disabled={submitting}
              >
                {survey.yesLabel}
              </button>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => void handleNo()}
                disabled={submitting}
              >
                {survey.noLabel}
              </button>
            </div>
          </>
        ) : (
          <>
            <h2 id="survey-modal-title" className={styles.title}>알려주셔서 감사합니다</h2>
            <p className={styles.body}>
              {survey.memoPrompt || '어떤 분인지 간단히 적어주실 수 있나요? (선택)'}
            </p>
            <input
              type="text"
              className={styles.input}
              value={memo}
              onChange={(e) => setMemo(e.target.value)}
              maxLength={200}
              placeholder="누구 지인인지 간단히 입력"
              autoFocus
            />
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={() => void handleSubmitMemo()}
                disabled={submitting}
              >
                남기기
              </button>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => {
                  showToast('감사합니다', 'info');
                  onDone();
                }}
                disabled={submitting}
              >
                건너뛰기
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
