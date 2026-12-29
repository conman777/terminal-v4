import { useEffect, useState } from 'react';
import { useGithubAccount } from '../utils/githubAccount';
import { apiGet, apiPost } from '../utils/api';

const icons = {
  commit: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3.5" /><path d="M3 12h5.5M15.5 12H21" /></svg>,
  sparkle: <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.5 2.5M15.2 15.2l2.5 2.5M6.3 17.7l2.5-2.5M15.2 8.8l2.5-2.5" /></svg>,
};

function splitCommitMessage(message) {
  const [title, ...rest] = message.trim().split('\n');
  return { title: title.trim(), body: rest.join('\n').trim() };
}

const joinMessage = ({ title, body }) => [title, body].filter(Boolean).join('\n\n');
const STATUS_LABELS = { M: 'Modified', A: 'Added', D: 'Deleted', '?': 'New', R: 'Renamed', T: 'Type changed' };

// The uncommitted files of the thread's repository, with every file ticked to start with.
function useUncommittedFiles(cwd, open, files) {
  const [state, setState] = useState({ list: null, selected: new Set(), error: '' });
  useEffect(() => {
    if (!open || !cwd || files <= 0) return undefined;
    let current = true;
    Promise.resolve(apiGet(`/api/workspace/git/status?${new URLSearchParams({ path: cwd, mode: 'uncommitted' })}`))
      .then(status => {
        if (!current || !Array.isArray(status?.files)) return;
        setState({ list: status.files, selected: new Set(status.files.map(file => file.path)), error: '' });
      })
      .catch(failure => { if (current) setState({ list: null, selected: new Set(), error: failure?.message || 'Changed files unavailable' }); });
    return () => { current = false; };
  }, [cwd, open, files]);
  return [state, setState];
}

// T3 Code's "Commit, push & PR" row: pick the files, draft the text with the thread's agent, ship it.
export function ThreadGitActions({ cwd, branch, files, onChanged, agent, getLatestRequest }) {
  const [githubAccount] = useGithubAccount(cwd);
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [pullRequest, setPullRequest] = useState({ title: '', body: '' });
  const [pullRequestOpen, setPullRequestOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [drafting, setDrafting] = useState('');
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [{ list, selected, error: listError }, setFiles] = useUncommittedFiles(cwd, open, files);
  const hasChanges = files > 0;
  const allSelected = !list || selected.size === list.length;
  const chosen = list ? list.filter(file => selected.has(file.path)).map(file => file.path) : null;
  const busy = pending || Boolean(drafting);
  const ready = !busy && (!hasChanges || (message.trim().length > 0 && (!list || selected.size > 0)));

  const toggle = path => setFiles(state => {
    const next = new Set(state.selected);
    if (next.has(path)) next.delete(path); else next.add(path);
    return { ...state, selected: next };
  });
  const toggleAll = () => setFiles(state => ({ ...state, selected: allSelected ? new Set() : new Set(state.list.map(file => file.path)) }));

  const draft = async (kind) => {
    setDrafting(kind); setError(''); setResult(null);
    try {
      const request = getLatestRequest?.()?.trim();
      const selection = kind === 'commit' ? (allSelected ? null : chosen) : (hasChanges ? chosen : null);
      const text = await apiPost('/api/workspace/git/generate', {
        path: cwd, kind, ...(selection ? { files: selection } : {}), ...(request ? { request } : {}), ...(agent ? { provider: agent } : {}),
      });
      if (kind === 'commit') setMessage(joinMessage(text));
      else setPullRequest({ title: text.title || '', body: text.body || '' });
    } catch (failure) {
      setError(failure?.message || 'Could not draft the text');
    } finally {
      setDrafting('');
    }
  };

  const run = async (action) => {
    setPending(true);
    setError('');
    setResult(null);
    try {
      let text = `Pushed ${branch}`;
      let pullRequestUrl = null;
      if (hasChanges) {
        const commit = await apiPost('/api/workspace/git/commit', { path: cwd, message: message.trim(), push: action !== 'commit', ...(allSelected ? {} : { files: chosen }) });
        text = commit.pushed ? `Committed and pushed ${commit.branch}` : `Committed to ${commit.branch}`;
      } else if (action === 'push') {
        await apiPost('/api/workspace/git/push', { path: cwd });
      }
      if (action === 'pr') {
        const { title, body } = pullRequest.title.trim()
          ? { title: pullRequest.title.trim(), body: pullRequest.body.trim() }
          : hasChanges ? splitCommitMessage(message) : { title: branch, body: '' };
        pullRequestUrl = (await apiPost('/api/workspace/git/pull-request', { path: cwd, title, body, ...(githubAccount && { githubAccount }) })).url || null;
        text = 'Pull request created';
        setPullRequest({ title: '', body: '' });
      }
      setMessage('');
      setResult({ text, pullRequest: pullRequestUrl });
      onChanged?.();
    } catch (failure) {
      setError(failure?.message || 'Git action failed');
    } finally {
      setPending(false);
    }
  };

  const generateButton = (kind, label) => (
    <button type="button" className="thread-git-generate" aria-label={label} title={label} disabled={busy || (kind === 'commit' && list && selected.size === 0)} onClick={() => draft(kind)}>
      {icons.sparkle}<span>{drafting === kind ? 'Writing…' : 'Generate'}</span>
    </button>
  );

  return (
    <div className="thread-git-actions">
      <button type="button" className="thread-details-row" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        {icons.commit}<span>Commit, push & PR</span>
      </button>
      {open && <div className="thread-git-form">
        {githubAccount && <span className="thread-git-note">Pull requests use {githubAccount}</span>}
        {hasChanges && list && list.length > 0 && <fieldset className="thread-git-files" disabled={busy}>
          <legend className="thread-git-label">Files to commit · {selected.size} of {list.length}</legend>
          <label className="thread-git-file thread-git-all">
            <input type="checkbox" checked={allSelected} ref={box => { if (box) box.indeterminate = selected.size > 0 && !allSelected; }} onChange={toggleAll} aria-label={`All files (${list.length})`} />
            <span>All files</span>
          </label>
          <ul>
            {list.map(file => <li key={file.path}>
              <label className="thread-git-file" title={file.path}>
                <input type="checkbox" checked={selected.has(file.path)} onChange={() => toggle(file.path)} aria-label={file.path} />
                <span className={`thread-git-status thread-git-status-${file.status === '?' ? 'new' : file.status.toLowerCase()}`} title={STATUS_LABELS[file.status] || file.status}>{file.status === '?' ? 'A' : file.status}</span>
                <span className="thread-git-path">{file.path}</span>
                {!file.binary && (file.added || file.removed) ? <span className="thread-git-delta"><span className="thread-git-added">+{file.added ?? 0}</span> <span className="thread-git-removed">−{file.removed ?? 0}</span></span> : null}
              </label>
            </li>)}
          </ul>
        </fieldset>}
        {listError && <p className="thread-git-note">{listError}. Every change will be committed.</p>}
        {hasChanges && <div className="thread-git-field">
          <div className="thread-git-field-head"><span className="thread-git-label">Commit message</span>{generateButton('commit', 'Generate commit message')}</div>
          <textarea aria-label="Commit message" placeholder="feat: describe the change" rows={3} maxLength={2000}
            value={message} onChange={event => setMessage(event.target.value)} disabled={busy} />
        </div>}
        <div className="thread-git-pr">
          <button type="button" className="thread-git-disclosure" aria-expanded={pullRequestOpen} onClick={() => setPullRequestOpen(value => !value)}>
            <span aria-hidden="true">{pullRequestOpen ? '▾' : '▸'}</span> Pull request text
          </button>
          {pullRequestOpen && <div className="thread-git-field">
            <div className="thread-git-field-head"><span className="thread-git-label">{hasChanges ? 'Uses the commit message when empty' : 'Uses the branch name when empty'}</span>{generateButton('pullRequest', 'Generate pull request text')}</div>
            <input type="text" aria-label="Pull request title" placeholder="Title" maxLength={256} value={pullRequest.title} disabled={busy}
              onChange={event => setPullRequest(value => ({ ...value, title: event.target.value }))} />
            <textarea aria-label="Pull request description" placeholder="Description (Markdown)" rows={5} maxLength={20000} value={pullRequest.body} disabled={busy}
              onChange={event => setPullRequest(value => ({ ...value, body: event.target.value }))} />
          </div>}
        </div>
        <div className="thread-git-buttons">
          {hasChanges ? <>
            <button type="button" disabled={!ready} onClick={() => run('commit')}>Commit</button>
            <button type="button" disabled={!ready} onClick={() => run('push')}>Commit & push</button>
            <button type="button" className="thread-git-primary" disabled={!ready} onClick={() => run('pr')}>Commit, push & create PR</button>
          </> : <>
            <button type="button" disabled={busy} onClick={() => run('push')}>Push branch</button>
            <button type="button" className="thread-git-primary" disabled={busy} onClick={() => run('pr')}>Create pull request</button>
          </>}
        </div>
        {(pending || drafting) && <p role="status" className="thread-git-note">{drafting ? 'Drafting with the agent…' : 'Working…'}</p>}
        {error && <p role="alert" className="thread-git-note thread-git-error">{error}</p>}
        {result && <p role="status" className="thread-git-note">{result.text}
          {result.pullRequest && <> · <a href={result.pullRequest} target="_blank" rel="noreferrer">Open pull request</a></>}</p>}
      </div>}
    </div>
  );
}

export { OpenInEditorPicker as OpenInEditorRow, resetInstalledEditorsCache } from './OpenInEditorPicker';
export { PullRequestRow as PullRequestStatus } from './PullRequestRow';
