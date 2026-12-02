import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import {
  abbreviateHome,
  buildPathRows,
  classifyListError,
  cleanPastedPath,
  isPathLike,
  lookupPath,
  pasteReplacement,
  pathCompletion,
} from '../utils/projectPathInput';

const LOOKUP_DEBOUNCE_MS = 150;
const DEFAULT_PLACEHOLDER = 'Paste a path, or type ~/ to browse…';
const EMPTY_LOOKUP = { typed: '', lookup: null, home: null };

const FOLDER_ICON = <svg className="composer-picker-path-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /></svg>;

async function listFolder(path, signal) {
  try {
    const response = await apiFetch(path ? `/api/fs/list?path=${encodeURIComponent(path)}` : '/api/fs/list', { signal });
    const body = await response.json().catch(() => null);
    if (!response.ok) return { ok: false, kind: classifyListError(body?.error || body?.message) };
    if (typeof body?.path !== 'string' || !Array.isArray(body.folders)) return { ok: false, kind: 'error' };
    return { ok: true, data: { path: body.path, folders: body.folders } };
  } catch {
    return { ok: false, kind: 'error' };
  }
}

function usePathLookup(typed, active) {
  const [state, setState] = useState(EMPTY_LOOKUP);
  const homeRef = useRef(null);
  const cacheRef = useRef(new Map());
  const requestRef = useRef(0);
  const controllerRef = useRef(null);
  const timerRef = useRef(null);

  const run = useCallback(async value => {
    clearTimeout(timerRef.current);
    const requestId = ++requestRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const list = async path => {
      const hit = cacheRef.current.get(path);
      if (hit) return hit;
      const result = await listFolder(path, controller.signal);
      if (result.ok) cacheRef.current.set(path, result);
      return result;
    };
    if (!homeRef.current && value.startsWith('~')) {
      const home = await listFolder('', controller.signal);
      if (home.ok) homeRef.current = home.data.path;
    }
    const lookup = await lookupPath({ typed: value, home: homeRef.current, list });
    if (requestId !== requestRef.current) return null;
    const next = { typed: value, lookup, home: homeRef.current };
    setState(next);
    return next;
  }, []);

  useEffect(() => {
    if (!active) return undefined;
    timerRef.current = setTimeout(() => { run(typed); }, LOOKUP_DEBOUNCE_MS);
    return () => clearTimeout(timerRef.current);
  }, [typed, active, run]);

  useEffect(() => () => {
    requestRef.current += 1;
    controllerRef.current?.abort();
  }, []);

  return { state: active ? state : EMPTY_LOOKUP, run };
}

function matchesText(option, query) {
  return `${option.label} ${option.description || ''} ${option.value}`.toLowerCase().includes(query);
}

export function ComposerPickerPathBody({ options, value, pathEntry, action, onPick, onAddPath, onBrowse }) {
  const baseId = useId();
  const input = useRef(null);
  const [text, setText] = useState('');
  const [nav, setNav] = useState({ key: '', index: 0 });
  const cleaned = cleanPastedPath(text);
  const pathMode = isPathLike(cleaned);
  const { state, run } = usePathLookup(cleaned, pathMode);
  const shown = pathMode && state.lookup ? state : null;
  const fresh = shown !== null && state.typed === cleaned;

  useEffect(() => {
    // On touch screens focusing would raise the keyboard over the project list every time.
    if (window.matchMedia?.('(pointer: coarse)').matches) return;
    input.current?.focus();
  }, []);

  const pathRows = useMemo(
    () => (shown ? buildPathRows({ lookup: shown.lookup, typed: shown.typed, home: shown.home, projects: options }) : []),
    [shown, options]
  );
  const projectRows = useMemo(() => {
    if (pathMode) return [];
    const query = cleaned.toLowerCase();
    return options.filter(option => !query || matchesText(option, query)).map(option => ({ id: `project:${option.value}`, kind: 'project', option }));
  }, [pathMode, cleaned, options]);
  const items = useMemo(() => [
    ...pathRows,
    ...projectRows,
    ...(action ? [{ id: 'action', kind: 'action' }] : []),
  ], [pathRows, projectRows, action]);

  const itemsKey = items.map(item => item.id).join('|');
  const contentCount = pathRows.length + projectRows.length;
  const selectedIndex = pathMode ? 0 : Math.max(0, items.findIndex(item => item.kind === 'project' && item.option.value === value));
  const defaultIndex = contentCount ? selectedIndex : -1;
  const current = nav.key === itemsKey ? nav.index : defaultIndex;
  const active = items.length ? Math.min(current, items.length - 1) : -1;
  const itemId = index => `${baseId}-item-${index}`;

  useEffect(() => {
    if (active >= 0) document.getElementById(`${baseId}-item-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, itemsKey, baseId]);

  const completion = fresh && text === cleaned ? pathCompletion(shown.lookup) : null;
  const completionValue = completion ? `${cleaned.slice(0, cleaned.length - shown.lookup.leaf.length)}${completion.name}/` : '';

  function activate(item) {
    if (!item) return;
    if (item.kind === 'project') onPick(item.option.value);
    else if (item.kind === 'add') onAddPath(item.path);
    else if (item.kind === 'switch') onPick(item.projectValue);
    else if (item.kind === 'folder') { setText(item.nextValue); input.current?.focus(); }
    else if (item.kind === 'action') onBrowse();
  }

  async function activateDefault() {
    if (!pathMode || fresh) { activate(items[active]); return; }
    const next = await run(cleaned);
    if (!next) return;
    activate(buildPathRows({ lookup: next.lookup, typed: next.typed, home: next.home, projects: options })[0]);
  }

  function handleKeyDown(event) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!items.length) return;
      const down = event.key === 'ArrowDown';
      const index = active < 0 ? (down ? 0 : items.length - 1) : (active + (down ? 1 : -1) + items.length) % items.length;
      setNav({ key: itemsKey, index });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      activateDefault();
    } else if (event.key === 'Tab' && completion && !event.shiftKey) {
      event.preventDefault();
      setText(completionValue);
    }
  }

  function handlePaste(event) {
    const replacement = pasteReplacement(event.clipboardData?.getData('text') ?? '');
    if (replacement === null) return;
    event.preventDefault();
    setText(replacement);
  }

  const lookupKind = shown?.lookup.kind;
  let note = '';
  if (pathMode && !shown) note = 'Checking…';
  else if (pathMode && !pathRows.length) {
    if (lookupKind === 'denied') note = 'The server can’t open this folder';
    else if (lookupKind === 'error') note = 'Couldn’t check this path';
    else if (fresh) note = 'No folder here';
  } else if (!pathMode && cleaned && !projectRows.length) note = 'No matching project';

  let lastSection = '';
  const rowProps = (item, index) => ({
    id: itemId(index),
    className: index === active ? 'is-active' : undefined,
    onMouseDown: event => event.preventDefault(),
    onClick: () => activate(item),
  });

  return <>
    <div className="composer-picker-path-field">
      <div className="composer-picker-path-ghost" aria-hidden="true"><span>{text}</span>{completion?.ghost}</div>
      <input ref={input} className="composer-picker-path-input" type="text" role="combobox" aria-label="Project path or name"
        aria-expanded="true" aria-autocomplete="list" aria-activedescendant={active >= 0 ? itemId(active) : undefined}
        value={text} placeholder={pathEntry.placeholder || DEFAULT_PLACEHOLDER}
        spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off"
        onChange={event => setText(event.target.value)} onKeyDown={handleKeyDown} onPaste={handlePaste} />
      {completion && <kbd className="composer-picker-kbd">Tab</kbd>}
    </div>
    {items.map((item, index) => {
      if (item.kind === 'action') return null;
      if (item.kind === 'project') {
        const { option } = item;
        return <button key={item.id} type="button" role="menuitemradio" aria-checked={option.value === value} {...rowProps(item, index)}>
          <span className="composer-picker-option-copy"><span>{option.label}</span>{option.description && <small>{option.description}</small>}</span>
          {option.value === value && <span aria-hidden="true">✓</span>}
        </button>;
      }
      const heading = item.section && item.section !== lastSection ? <div key={`${item.id}:section`} className="composer-picker-section">{item.section}</div> : null;
      lastSection = item.section || lastSection;
      const props = rowProps(item, index);
      if (item.kind === 'folder') {
        return [heading, <button key={item.id} type="button" role="menuitem" {...props}>{FOLDER_ICON}<span className="composer-picker-option-copy"><span>{item.name}</span></span></button>];
      }
      const label = `${item.kind === 'switch' ? 'Switch to' : 'Add'} ${item.name}${item.fileFolder ? ' (the file’s folder)' : ''}`;
      return <button key={item.id} type="button" role="menuitem" {...props} className={`composer-picker-path-add${index === active ? ' is-active' : ''}`}>
        {FOLDER_ICON}
        <span className="composer-picker-option-copy"><span>{label}</span><small>{abbreviateHome(item.path, shown?.home)}</small></span>
        <kbd className="composer-picker-kbd">Enter</kbd>
      </button>;
    })}
    {note && <div className="composer-picker-note" role="status">{note}</div>}
    {action && <button type="button" role="menuitem" aria-label={action.label} {...rowProps(items[items.length - 1], items.length - 1)}
      className={`composer-picker-action${active === items.length - 1 ? ' is-active' : ''}`}>
      <span aria-hidden="true">+</span>{action.text || action.label}
    </button>}
  </>;
}
