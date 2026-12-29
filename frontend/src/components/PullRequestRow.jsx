import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { apiGet, apiPost } from '../utils/api';
import { getUser, subscribeAuth } from '../utils/auth';
import { getActiveEnvironment, subscribeEnvironment } from '../utils/remoteEnvironments';
import { setVisibleInterval } from '../utils/visibleInterval';
import { useGithubAccount } from '../utils/githubAccount';
import './ThreadCardExtras.css';

export const WATCH_INTERVAL_MS = 60000;
const REVIEW_LABELS = { APPROVED: 'Approved', CHANGES_REQUESTED: 'Changes requested', REVIEW_REQUIRED: 'Review needed' };
const METHODS = [['squash', 'Squash and merge'], ['merge', 'Create a merge commit'], ['rebase', 'Rebase and merge']];

const icon = <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3.5" /><path d="M3 12h5.5M15.5 12H21" /></svg>;

function describeChecks({ passed = 0, failed = 0, pending = 0 } = {}) {
  const parts = [passed && `${passed} passed`, failed && `${failed} failed`, pending && `${pending} running`].filter(Boolean);
  return parts.length ? parts.join(', ') : 'No checks';
}

export function confirmationFor(action, number, method, headSha) {
  return action === 'merge' ? `merge #${number} (${method}) @ ${headSha}` : `ready #${number} @ ${headSha}`;
}

function FailedWorkflow({ run, request, disabled, onRerun }) {
  const [log, setLog] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  async function loadLog() {
    setLoading(true);
    setError('');
    try {
      const result = await apiPost('/api/workspace/git/pull-request/action', {
        ...request, action: 'logs', runId: run.id, confirm: '',
      });
      if (result?.runId !== run.id || typeof result.log !== 'string') throw new Error('Unexpected log response.');
      setLog(result.log || 'No failed step output available.');
    } catch (failure) {
      setError(failure?.message || 'Could not load failed job logs.');
    } finally {
      setLoading(false);
    }
  }
  return <div className="thread-pr-confirm" role="group" aria-label={`Failed workflow ${run.id}`}>
    <span className="thread-git-note">{run.name} · Run {run.id}</span>
    <div className="thread-git-buttons">
      <button type="button" disabled={loading} onClick={log ? () => setLog(null) : loadLog}>{loading ? 'Loading…' : log ? 'Hide logs' : 'View failed logs'}</button>
      <button type="button" disabled={disabled} onClick={onRerun}>Rerun failed jobs</button>
    </div>
    {error && <span className="thread-git-error" role="alert">{error}</span>}
    {log && <pre className="thread-ci-log">{log}</pre>}
  </div>;
}

const subscribeScope = listener => { const stops = [subscribeAuth(listener), subscribeEnvironment(listener)]; return () => stops.forEach(stop => stop()); };
const scopeSnapshot = () => `${getUser()?.id || ''}\0${getActiveEnvironment()?.id || ''}`;

export function PullRequestRow({ cwd, branch, refreshKey = 0, onInsertPrompt }) {
  const identity = useSyncExternalStore(subscribeScope, scopeSnapshot);
  const [account, selectAccount] = useGithubAccount(cwd);
  const scope = `${identity}\0${cwd || ''}\0${branch || ''}`;
  return <PullRequestScope key={JSON.stringify([scope, account])} account={account} selectAccount={selectAccount} recoveryKey={`terminal-pr-action:${JSON.stringify(scope)}`} cwd={cwd} branch={branch} refreshKey={refreshKey} onInsertPrompt={onInsertPrompt} />;
}

function PullRequestScope({ account, selectAccount, cwd, branch, refreshKey, recoveryKey, onInsertPrompt }) {
  const [pullRequest, setPullRequest] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [repository, setRepository] = useState('');
  const [problem, setProblem] = useState('');
  const [watch, setWatch] = useState(null);
  const [confirming, setConfirming] = useState(null);
  const [runId, setRunId] = useState(null);
  const [method, setMethod] = useState('squash');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [needsReview, setNeedsReview] = useState(() => {
    try { return sessionStorage.getItem(recoveryKey) !== null; } catch { return true; }
  });
  const [reload, setReload] = useState(0);
  const generation = useRef(0);

  const refresh = useCallback(() => setReload(value => value + 1), []);

  useEffect(() => {
    if (!cwd || !branch) { setPullRequest(null); setProblem(''); return undefined; }
    let cancelled = false;
    const controller = new AbortController();
    Promise.resolve().then(() => apiGet(`/api/workspace/git/pull-request?${new URLSearchParams({ path: cwd, ...(account && { githubAccount: account }) })}`, { signal: controller.signal }))
      .then(data => {
        if (cancelled) return;
        setAccounts(data?.githubAccounts || []);
        if (data?.availability === 'error') {
          setProblem(data.reason || 'Pull request status could not be checked');
          return;
        }
        setPullRequest(data?.pullRequest || null);
        setRepository(data?.repository || '');
        setProblem('');
      })
      .catch(() => { if (!cancelled) setProblem('Pull request status could not be loaded'); });
    return () => { cancelled = true; controller.abort(); };
  }, [account, branch, cwd, refreshKey, reload]);

  useEffect(() => () => { generation.current += 1; }, []);

  const open = pullRequest?.state === 'OPEN' && !!pullRequest.headSha && !!repository;
  const watchKey = open ? JSON.stringify([repository, pullRequest.url, pullRequest.number]) : null;
  const watching = !!watch && watch === watchKey;
  useEffect(() => {
    if (!watching) { setWatch(null); return undefined; }
    return setVisibleInterval(refresh, WATCH_INTERVAL_MS);
  }, [watching, refresh]);

  useEffect(() => { setConfirming(null); setError(''); }, [pullRequest?.number, pullRequest?.headSha, branch, cwd]);

  const selector = accounts.length || account ? <label className="thread-pr-confirm">GitHub account
    <select aria-label="GitHub account" value={account} disabled={pending} onChange={event => {
      try { selectAccount(event.target.value); } catch { setProblem('Cannot store GitHub account selection in this browser.'); }
    }}>
      <option value="">Default GitHub CLI account</option>
      {account && !accounts.includes(account) && <option value={account} disabled>{account} (unavailable)</option>}
      {accounts.map(name => <option key={name} value={name}>{name}</option>)}
    </select>
    <small>For pull requests and checks in this folder. Git pushes use your Git credentials.</small>
  </label> : null;
  if (problem && !pullRequest) return <>{selector}<p role="status" className="thread-git-note">{problem}</p></>;
  if (!pullRequest?.url) return selector;

  const review = REVIEW_LABELS[pullRequest.review];
  const state = pullRequest.state === 'OPEN' ? (pullRequest.isDraft ? ' · draft' : '') : ` · ${String(pullRequest.state || '').toLowerCase()}`;
  const conflicting = open && pullRequest.mergeable === 'CONFLICTING';
  const failed = pullRequest.checks?.failed;
  const issues = [
    Number.isSafeInteger(failed) && failed > 0 && `${failed} ${failed === 1 ? 'check' : 'checks'} failed`,
    pullRequest.review === 'CHANGES_REQUESTED' && 'Changes requested',
    conflicting && 'Merge conflict',
  ].filter(Boolean).join(' · ');
  const canDraft = open && issues && onInsertPrompt && !problem && !needsReview
    && Number.isSafeInteger(pullRequest.number) && /^[a-f0-9]{7,64}$/i.test(pullRequest.headSha);
  const draft = () => onInsertPrompt(`Investigate PR #${pullRequest.number} in this repository at commit ${pullRequest.headSha}. ${issues}. Verify the current PR and commit first. Read the checks and reviews, then suggest a fix. Do not change files, post comments or merge.`);
  const canReady = open && !problem && pullRequest.isDraft;
  const canMerge = open && !problem && !pullRequest.isDraft && !conflicting;

  const rerunning = confirming === 'rerun';
  const failedRuns = pullRequest.failedRuns || [];
  const request = { path: cwd, ...(account && { githubAccount: account }), repository, number: pullRequest.number, headSha: pullRequest.headSha, url: pullRequest.url };
  const currentAction = !rerunning || failedRuns.some(run => run.id === runId);
  const confirm = async () => {
    if (pending || needsReview || !confirming || !currentAction) return;
    try {
      sessionStorage.setItem(recoveryKey, 'pending');
    } catch {
      setError('Cannot save the action recovery record. Enable session storage and try again.');
      return;
    }
    const token = ++generation.current;
    setPending(true);
    setError('');
    const body = { ...request, action: confirming, confirm: confirmationFor(confirming, pullRequest.number, method, pullRequest.headSha) };
    if (rerunning) {
      body.runId = runId;
      body.confirm = `rerun ${runId} #${pullRequest.number} @ ${pullRequest.headSha}`;
    }
    if (confirming === 'merge') body.method = method;
    try {
      const receipt = await apiPost('/api/workspace/git/pull-request/action', body);
      if (receipt?.done !== true || receipt.action !== body.action || receipt.number !== body.number || (rerunning && receipt.runId !== runId)) {
        throw new Error('The pull request action could not be confirmed. Check its status before retrying.');
      }
      if (token === generation.current) {
        try { sessionStorage.removeItem(recoveryKey); } catch { throw new Error('The action completed, but its recovery record could not be cleared.'); }
        setConfirming(null);
        refresh();
      }
    } catch (failure) {
      if (token === generation.current) {
        setError(failure?.message || 'The pull request action failed. Refresh to see its current state.');
        setNeedsReview(true);
      }
    } finally {
      if (token === generation.current) setPending(false);
    }
  };

  return (
    <div className="thread-pr">
      {selector}
      <a className={`thread-details-row thread-pr-status${pullRequest.checks?.failed ? ' failing' : ''}`} href={pullRequest.url} target="_blank" rel="noreferrer">
        {icon}<span>{`PR #${pullRequest.number} · ${describeChecks(pullRequest.checks)}${review ? ` · ${review}` : ''}${state}`}</span>
      </a>
      {conflicting && <p className="thread-git-note thread-git-error thread-pr-conflict">Merge conflicts with the base branch</p>}
      {problem && <p role="status" className="thread-git-note">{problem}. Showing the last known state.</p>}
      {watching && !problem && <p role="status" className="thread-git-note">
        {[describeChecks(pullRequest.checks), review, conflicting && 'Merge conflict'].filter(Boolean).join(' · ')}. Checking every minute while details are open and visible.
      </p>}
      {open && <div className="thread-pr-actions">
        {canReady && <button type="button" disabled={pending || needsReview} onClick={() => setConfirming('ready')}>Mark ready</button>}
        {canMerge && <button type="button" disabled={pending || needsReview} onClick={() => setConfirming('merge')}>Merge</button>}
        <button type="button" aria-pressed={watching} onClick={() => setWatch(watching ? null : watchKey)}>{watching ? 'Watching' : 'Watch'}</button>
        <button type="button" disabled={pending} onClick={refresh}>Refresh</button>
        {canDraft && <button type="button" disabled={pending} onClick={draft}>Add to draft</button>}
      </div>}
      {open && !problem && failedRuns.map(run => <FailedWorkflow
        key={`${pullRequest.url}:${pullRequest.headSha}:${run.id}`}
        run={run} request={request} disabled={pending || needsReview}
        onRerun={() => { setRunId(run.id); setConfirming('rerun'); }}
      />)}
      {confirming && currentAction && !problem && <div className="thread-pr-confirm" role="group" aria-label="Confirm pull request action">
        {confirming === 'merge' && <label>Merge method<select value={method} disabled={pending} onChange={event => setMethod(event.target.value)}>
          {METHODS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>}
        <p className="thread-git-note">{rerunning ? `Run failed jobs and dependent jobs again in GitHub Actions run ${runId}. This can use billable minutes and trigger deployments.` : confirming === 'merge' ? `This ${method}s pull request #${pullRequest.number} into its base branch on GitHub using your gh login.` : `This marks pull request #${pullRequest.number} ready for review on GitHub.`} Reviewed commit {String(pullRequest.headSha || '').slice(0, 7)}.</p>
        <div className="thread-git-buttons">
          <button type="button" className="thread-git-primary" disabled={pending || needsReview} onClick={confirm}>{rerunning ? `Confirm rerun ${runId}` : confirming === 'merge' ? `Confirm merge #${pullRequest.number}` : `Confirm ready #${pullRequest.number}`}</button>
          <button type="button" disabled={pending} onClick={() => { setConfirming(null); setError(''); }}>Cancel</button>
        </div>
      </div>}
      {pending && <p role="status" className="thread-git-note">Working…</p>}
      {error && <p role="alert" className="thread-git-note thread-git-error">{error}</p>}
      {needsReview && <div role="status" className="thread-git-note">
        <p>The previous action may still complete. Check this pull request on GitHub before trying again.</p>
        <button type="button" onClick={() => {
          try { sessionStorage.removeItem(recoveryKey); } catch { setError('Cannot clear the action recovery record. Enable session storage and try again.'); return; }
          setNeedsReview(false);
          setConfirming(null);
          setError('');
          refresh();
        }}>I've checked on GitHub</button>
      </div>}
    </div>
  );
}
