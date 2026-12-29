import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getEnvironmentStorage, subscribeEnvironment } from '../utils/remoteEnvironments';
import { getPreferredSessionTopic } from '../utils/sessionTopic';
import { projectNameFromPath } from '../utils/projectBadge';

const STORAGE_KEY = 'pinnedThreadGroups';
const CHANGE = 'v4-pinned-thread-groups';

function subscribe(listener) {
  const unsubscribe = subscribeEnvironment(listener);
  window.addEventListener('storage', listener);
  window.addEventListener(CHANGE, listener);
  return () => {
    unsubscribe();
    window.removeEventListener('storage', listener);
    window.removeEventListener(CHANGE, listener);
  };
}

function read() {
  try { return getEnvironmentStorage().getItem(STORAGE_KEY); }
  catch { return null; }
}

function parse(value) {
  try {
    return JSON.parse(value)?.filter(group => typeof group?.name === 'string'
      && Array.isArray(group.ids) && group.ids.every(id => typeof id === 'string')) ?? [];
  } catch { return []; }
}

const topic = session => getPreferredSessionTopic(session.thread?.topic, session.title || 'New session');

export function PinnedThreadGroups({ sessions, onSelect, activeId }) {
  const groups = parse(useSyncExternalStore(subscribe, read));
  return groups.map(group => {
    const members = group.ids.map(id => sessions.get(id)).filter(session => session && !session.thread?.archived);
    if (!members.length) return null;
    return <details key={group.name} className="threads-custom-group" open>
      <summary>{group.name} · {members.length}</summary>
      {members.map(session => <button key={session.id} type="button" aria-current={activeId === session.id ? 'page' : undefined}
        aria-label={group.name + ' / ' + topic(session)} onClick={() => onSelect(session.id)}>
        <span>{topic(session)}</span>
        <small>{projectNameFromPath(session.thread?.projectPath || session.cwd || '')}</small>
      </button>)}
    </details>;
  });
}

export function PinnedGroupDialog({ session, onClose }) {
  const dialog = useRef(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const groups = parse(useSyncExternalStore(subscribe, read));
  useEffect(() => {
    const element = dialog.current;
    if (element.showModal) element.showModal();
    else element.open = true;
    return () => element.close?.();
  }, []);
  function save(next) {
    try {
      getEnvironmentStorage().setItem(STORAGE_KEY, JSON.stringify(next.filter(group => group.ids.length)));
    } catch {
      setError('Could not save pinned groups. Check browser storage.');
      return;
    }
    window.dispatchEvent(new Event(CHANGE));
    onClose();
  }
  function create(event) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    if (groups.some(group => group.name.toLowerCase() === trimmed.toLowerCase())) {
      setError('That group already exists.');
      return;
    }
    save([...groups, { name: trimmed, ids: [session.id] }]);
  }
  return <dialog ref={dialog} aria-label="Pinned groups" className="threads-group-dialog" onCancel={onClose}>
    <h3>Pinned groups</h3>
    <p>{topic(session)}</p>
    {groups.map(group => {
      const included = group.ids.includes(session.id);
      return <button key={group.name} type="button" onClick={() => save(groups.map(item => item !== group ? item : {
        name: group.name, ids: included ? group.ids.filter(id => id !== session.id) : [...group.ids, session.id],
      }))}>{included ? 'Remove from ' : 'Add to '}{group.name}</button>;
    })}
    <form onSubmit={create}>
      <label>New group name<input value={name} maxLength={64} onChange={event => { setName(event.target.value); setError(''); }} /></label>
      {error && <p role="alert">{error}</p>}
      <button type="submit" disabled={!name.trim()}>Create and pin</button>
      <button type="button" onClick={onClose}>Cancel</button>
    </form>
  </dialog>;
}
