import { useState, useEffect, useRef, useId } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { authenticateWithPasskey } from '../utils/passkey';
import { beginAuthChange, isAuthScopeCurrent } from '../utils/auth';
import { resolveHomeApiUrl } from '../utils/apiBase';
import './LoginPage.css';

const LAST_LOCAL_USER_KEY = 'v4:lastLocalTestingUser';
const SIGNED_OUT_FLAG_KEY = 'v4:signedOutExplicitly';

function readStorage(storage, key) {
  try { return storage.getItem(key) || ''; } catch { return ''; }
}

function writeStorage(storage, key, value) {
  try {
    if (value) storage.setItem(key, value);
    else storage.removeItem(key);
  } catch { /* ignore unavailable storage */ }
}

export default function LoginPage() {
  const errorId = useId();
  const headingId = useId();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [localError, setLocalError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isPasskeySubmitting, setIsPasskeySubmitting] = useState(false);
  const [authMode, setAuthMode] = useState('password');
  const localTesting = authMode === 'local-testing';
  const liveRef = useRef(true);
  const autoEnteredRef = useRef(false);
  useEffect(() => { liveRef.current = true; return () => { liveRef.current = false; }; }, []);

  const { login, loginWithPasskeyResult, error: authError, cleanupNotice } = useAuth();

  useEffect(() => {
    const controller = new AbortController();
    fetch(resolveHomeApiUrl('/api/auth/mode'), { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(value => {
        if (controller.signal.aborted || value?.mode !== 'local-testing') return;
        setAuthMode('local-testing');
        const params = new URLSearchParams(window.location.search);
        const queryUser = (params.get('user') || '').trim();
        const savedUser = readStorage(window.localStorage, LAST_LOCAL_USER_KEY).trim();
        const signedOut = Boolean(readStorage(window.sessionStorage, SIGNED_OUT_FLAG_KEY));
        const targetUser = queryUser || (!signedOut ? savedUser : '');

        if (queryUser) {
          params.delete('user');
          const nextSearch = params.toString();
          const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
          try { window.history.replaceState({}, '', nextUrl); } catch { /* ignore history restrictions */ }
        }

        if (savedUser || queryUser) {
          setUsername(queryUser || savedUser);
        }

        if (targetUser && !autoEnteredRef.current) {
          autoEnteredRef.current = true;
          writeStorage(window.localStorage, LAST_LOCAL_USER_KEY, targetUser);
          writeStorage(window.sessionStorage, SIGNED_OUT_FLAG_KEY, '');
          setIsSubmitting(true);
          Promise.resolve(login(targetUser, undefined, 'local-testing'))
            .catch(() => {})
            .finally(() => { if (liveRef.current) setIsSubmitting(false); });
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [login]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLocalError('');

    if (!username.trim() || !localTesting && !password) {
      setLocalError(localTesting ? 'Enter a username' : 'Username and password are required');
      return;
    }

    setIsSubmitting(true);
    try {
      if (localTesting) {
        const trimmed = username.trim();
        writeStorage(window.localStorage, LAST_LOCAL_USER_KEY, trimmed);
        writeStorage(window.sessionStorage, SIGNED_OUT_FLAG_KEY, '');
        await login(trimmed, undefined, 'local-testing');
      } else {
        await login(username.trim(), password);
      }
    } catch (err) {
      // Error is set in auth context
    } finally {
      setIsSubmitting(false);
    }
  };

  const handlePasskeyLogin = async () => {
    if (!username.trim()) {
      setLocalError('Enter your username first to use Passkey');
      return;
    }
    const scope = beginAuthChange();
    const current = () => liveRef.current && isAuthScopeCurrent(scope);
    setLocalError('');
    setIsPasskeySubmitting(true);
    try {
      const data = await authenticateWithPasskey(username.trim());
      if (current()) loginWithPasskeyResult(data, scope);
    } catch (err) {
      if (!current()) return;
      if (err.name === 'NotAllowedError') {
        setLocalError('Passkey sign-in was cancelled');
      } else {
        setLocalError(err.message || 'Passkey sign-in failed');
      }
    } finally {
      if (liveRef.current) setIsPasskeySubmitting(false);
    }
  };

  // Security: only set in a gitignored local env file for a local-only test account.
  const testLoginUsername = import.meta.env.VITE_TEST_LOGIN_USERNAME;
  const testLoginPassword = import.meta.env.VITE_TEST_LOGIN_PASSWORD;
  const hasTestLogin = Boolean(testLoginUsername && testLoginPassword);

  const handleTestLogin = async () => {
    setLocalError('');
    setIsSubmitting(true);
    try {
      await login(testLoginUsername, testLoginPassword);
    } catch (err) {
      // Error is set in auth context
    } finally {
      setIsSubmitting(false);
    }
  };

  const error = localError || authError;

  return (
    <main className="pro-login-wrapper">
      <section className="pro-login-card" aria-labelledby={headingId}>
        <header className="pro-card-brand">
          <div className="pro-logo-container">
            <span className="pro-logo-mark" aria-hidden="true">
              <svg className="pro-logo" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="5 8 10 12 5 16" />
                <line x1="12" y1="16" x2="19" y2="16" />
              </svg>
            </span>
            <span className="pro-logo-text">Terminal V4</span>
          </div>
          <span className="pro-login-mode">{localTesting ? 'Local testing' : 'Workspace sign-in'}</span>
        </header>

        <div className="pro-form-header">
          <h1 id={headingId} className="pro-form-title">{localTesting ? 'Choose your username' : 'Sign in'}</h1>
          <p className="pro-form-subtitle">
            {localTesting
              ? 'Your username opens your testing account. Use the same name to return to your work.'
              : 'Authenticate with your account credentials or passkey.'}
          </p>
        </div>

        {cleanupNotice && <p className="pro-cleanup-notice" role="status">{cleanupNotice}</p>}
        {error && (
          <div className="pro-error" id={errorId} role="alert">
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="pro-form">
          <div className="pro-input-group">
            <label htmlFor="username">Username</label>
            <input
              id="username"
              name="username"
              type="text"
              className="pro-input"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder={localTesting ? 'e.g. developer' : 'Your username'}
              autoComplete="username"
              disabled={isSubmitting}
              aria-describedby={error ? errorId : undefined}
              spellCheck="false"
            />
          </div>

          {!localTesting && (
            <div className="pro-input-group">
              <label htmlFor="password">Password</label>
              <input
                id="password"
                name="password"
                type="password"
                className="pro-input"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••••••"
                autoComplete="current-password"
                disabled={isSubmitting}
                aria-describedby={error ? errorId : undefined}
              />
            </div>
          )}

          <button type="submit" className="pro-submit-btn" disabled={isSubmitting || isPasskeySubmitting}>
            {isSubmitting ? 'Opening...' : localTesting ? 'Open workspace' : 'Initialize Session'}
          </button>

          {!localTesting && (
            <>
              <div className="pro-divider"><span>or</span></div>

              <button
                type="button"
                className="pro-passkey-btn"
                onClick={handlePasskeyLogin}
                disabled={isPasskeySubmitting || isSubmitting}
              >
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                  <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                </svg>
                {isPasskeySubmitting ? 'Awaiting Device...' : 'Authenticate with Passkey'}
              </button>
            </>
          )}

          {!localTesting && hasTestLogin && (
            <button
              type="button"
              className="pro-passkey-btn pro-test-login-btn"
              onClick={handleTestLogin}
              disabled={isSubmitting || isPasskeySubmitting}
            >
              Log in as test user
            </button>
          )}
        </form>
      </section>
    </main>
  );
}
