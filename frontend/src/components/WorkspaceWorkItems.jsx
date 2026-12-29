import { useState, useSyncExternalStore } from 'react';
import { getEnvironmentCacheScope, getEnvironmentStorage, subscribeEnvironment } from '../utils/remoteEnvironments';
import { parseWorkItemLink } from '../utils/workItemLink';
import './WorkspaceWorkItems.css';

function scopeKey() {
  const { identity, environment } = getEnvironmentCacheScope();
  return identity ? JSON.stringify([identity, environment]) : '';
}

function readLinks(key) {
  const stored = JSON.parse(getEnvironmentStorage().getItem(key) || '[]');
  if (!Array.isArray(stored)) throw new Error('Invalid saved links');
  return stored.flatMap(row => {
    const item = parseWorkItemLink(row?.url);
    return item && typeof row.session === 'string' && row.session ? [{ ...item, session: row.session }] : [];
  });
}

export function WorkspaceWorkItems(props) {
  const scope = useSyncExternalStore(subscribeEnvironment, scopeKey);
  if (!scope || !props.workspacePath) return <p>Open a project to manage thread links.</p>;
  return <WorkItems key={JSON.stringify([scope, props.workspacePath, props.currentSessionId])} {...props}/>;
}

function WorkItems({ workspacePath, currentSessionId, onInsertPrompt, onSelectSession }) {
  const key = 'work-items:' + workspacePath;
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [links, setLinks] = useState(() => {
    try { return readLinks(key); } catch { return null; }
  });
  if (!links) return <p role="alert">Could not read saved links on this device.</p>;

  function update(item, remove = false) {
    if (!item) return setError('Enter a GitLab.com merge request or Linear issue URL.');
    try {
      const current = readLinks(key);
      const kept = current.filter(row => row.session !== item.session || row.url !== item.url);
      if (!remove && kept.length !== current.length) return setError('This URL is already linked to this thread.');
      const next = remove ? kept : [item, ...kept];
      if (!remove && next.length > 100) return setError('Remove a link before adding more than 100 to this project.');
      const storage = getEnvironmentStorage();
      if (next.length) storage.setItem(key, JSON.stringify(next.map(({ session, url }) => ({ session, url }))));
      else storage.removeItem(key);
      setLinks(next);
      setError('');
      if (!remove) setInput('');
    } catch {
      setError('Could not save links on this device.');
    }
  }

  return <section className="workspace-work-items" aria-label="Thread links">
    <h3>Thread links</h3>
    <p>Save GitLab merge requests and Linear issues in this browser. Linking a URL does not fetch or change its contents.</p>
    {currentSessionId ? <form onSubmit={event => {
      event.preventDefault();
      const item = parseWorkItemLink(input);
      update(item && { ...item, session: currentSessionId });
    }}>
      <label>Merge request or issue URL
        <input type="text" inputMode="url" autoComplete="off" spellCheck={false} maxLength={2048}
          placeholder="https://linear.app/team/issue/APP-1" value={input} onChange={event => { setInput(event.target.value); setError(''); }} />
      </label>
      <button type="submit" disabled={!input.trim()}>Link to thread</button>
    </form> : <p>Open a thread to link a URL.</p>}
    {error && <p role="alert">{error}</p>}
    {links.map(({ label, url, session }) => <article key={JSON.stringify([session, url])}>
      <a href={url} target="_blank" rel="noopener noreferrer">{label}</a>
      <small>{session === currentSessionId ? 'Current thread' : 'Thread ' + session}</small>
      <div>
        {session !== currentSessionId && onSelectSession && <button type="button" onClick={() => onSelectSession(session)}>Open thread</button>}
        {onInsertPrompt && <button type="button" onClick={() => onInsertPrompt(label + '\n' + url)}>Add to draft</button>}
        <button type="button" aria-label={'Unlink ' + label} onClick={() => update({ session, url }, true)}>Unlink</button>
      </div>
    </article>)}
  </section>;
}
