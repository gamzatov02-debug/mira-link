'use client';

import {retrySync, useSyncStatus} from '@/lib/store';
import Link from 'next/link';
import styles from './sync-status.module.css';

export function SyncStatus() {
  const status = useSyncStatus();
  if (status.mode === 'local') return null;
  const needsLogin = status.errorCode === 'UNAUTHORIZED' || status.errorCode === 'AUTH_REQUIRED' || status.errorCode === 'SCOPE_CHANGED';
  return <section
    className={styles.banner}
    role="status"
    aria-live="polite"
    data-sync-phase={status.phase}
    data-sync-revision={status.revision}
    data-sync-pending={status.pending || undefined}
  >
    <span className={styles.message}>{status.message}</span>
    {status.retryable && <button type="button" className={styles.retry} onClick={() => { void retrySync(); }}>
      {status.pending ? 'Проверить отправку' : 'Подключиться снова'}
    </button>}
    {needsLogin && (status.errorCode === 'SCOPE_CHANGED'
      ? <form action="/demo/auth/logout" method="post"><button type="submit" className={styles.retry}>Сменить аккаунт</button></form>
      : <Link className={styles.retry} href="/demo/login">Войти в демо</Link>)}
  </section>;
}
