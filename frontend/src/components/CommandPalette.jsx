import { isValidElement, useEffect, useId, useMemo, useRef, useState } from 'react';
import './CommandPalette.css';

const LIMIT = 50;
const MAC_MODIFIER_RE = /^[⌘⇧⌥⌃]+[^\s]+$/;
const TEXT_SHORTCUT_RE = /^(?:Ctrl|Cmd|Command|Alt|Opt|Option|Shift|Meta|Super)(?:\+(?:Ctrl|Cmd|Command|Alt|Opt|Option|Shift|Meta|Super))*\+[^\s+]+$/i;
const SPECIAL_KEY_RE = /^(?:Esc|Escape|Enter|Return|Tab|Space|F(?:[1-9]|1[0-2]))$/;

function looksLikeShortcut(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return MAC_MODIFIER_RE.test(trimmed) || TEXT_SHORTCUT_RE.test(trimmed) || SPECIAL_KEY_RE.test(trimmed);
}

function parseShortcutKeys(shortcut) {
  if (!shortcut) return [];
  if (Array.isArray(shortcut)) return shortcut.map(part => String(part).trim()).filter(Boolean);
  if (typeof shortcut !== 'string') return [];
  const trimmed = shortcut.trim();
  if (!trimmed) return [];
  if (trimmed.includes('+')) {
    return trimmed.split(/\+(?=.)/).map(part => part.trim()).filter(Boolean);
  }
  if (/\s+/.test(trimmed)) {
    return trimmed.split(/\s+/).filter(Boolean);
  }
  if (MAC_MODIFIER_RE.test(trimmed)) {
    const keys = [];
    let rest = trimmed;
    while (rest.length > 1 && '⌘⇧⌥⌃'.includes(rest[0])) {
      keys.push(rest[0]);
      rest = rest.slice(1);
    }
    if (rest) keys.push(rest);
    return keys;
  }
  return [trimmed];
}

function matchesQuery(tokens, fields) {
  if (tokens.length === 0) return true;
  const haystack = fields.filter(Boolean).join(' ').toLowerCase();
  return tokens.every(token => haystack.includes(token));
}

function PaletteIcon({ name }) {
  const paths = {
    search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
    command: <path d="m9 6 6 6-6 6" />,
    thread: <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />,
    project: <path d="M3 7V5h6l2 2h10v13H3Z" />,
    folder: <path d="M3 7V5h6l2 2h10v13H3Z" />,
    files: <path d="M3 7V5h6l2 2h10v13H3Z" />,
    bookmark: <path d="M19 21 12 16 5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />,
    settings: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 0 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 0 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 0 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 0 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></>,
    terminal: <><path d="m4 17 6-6-6-6" /><path d="M12 19h8" /></>,
    git: <><circle cx="6" cy="5" r="2" /><circle cx="18" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><path d="M6 7v10M18 7a8 8 0 0 1-8 8H6" /></>,
    browser: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></>,
    theme: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41" /></>,
    plus: <path d="M12 5v14M5 12h14" />,
    sidebar: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>,
    notes: <><path d="M14 3H5v18h14V8Z" /><path d="M14 3v5h5M9 13h6M9 17h4" /></>,
  };
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name] || paths.command}
    </svg>
  );
}

function renderItemIcon(item) {
  if (isValidElement(item.icon)) return item.icon;
  if (typeof item.icon === 'string' && item.icon) return <PaletteIcon name={item.icon} />;
  return <PaletteIcon name={item.kind} />;
}

// T3 Code's ⌘K palette: run workspace commands, jump to threads, projects, bookmarks, or settings.
export function CommandPalette({
  open,
  onClose,
  commands = [],
  threads = [],
  projects = [],
  bookmarks = [],
  settings = [],
  onSelectThread,
  onSelectProject,
  onSelectBookmark,
  onSelectSetting,
  placeholder = 'Type a command or search…',
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const input = useRef(null);
  const list = useRef(null);
  const keyboardSelection = useRef(false);
  const listId = useId();

  useEffect(() => {
    if (!open) return undefined;
    const opener = document.activeElement;
    setQuery('');
    setIndex(0);
    input.current?.focus();
    return () => {
      if ((document.activeElement === input.current || document.activeElement === document.body) && opener?.isConnected) {
        opener.focus?.({ preventScroll: true });
      }
    };
  }, [open]);

  const { flatResults, sections } = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const items = [];

    for (const command of commands) {
      if (!command) continue;
      if (!matchesQuery(tokens, [command.label, command.hint, command.section, ...(command.keywords || [])])) continue;
      const inferredShortcut = !command.shortcut && looksLikeShortcut(command.hint) ? command.hint : null;
      const shortcutKeys = parseShortcutKeys(command.shortcut || inferredShortcut);
      const displayHint = inferredShortcut ? '' : (command.hint || '');
      items.push({
        key: `c:${command.id}`,
        kind: 'command',
        section: command.section || 'Commands',
        label: command.label,
        hint: displayHint,
        shortcutKeys,
        icon: command.icon,
        run: command.run,
      });
    }

    for (const thread of threads) {
      if (!thread) continue;
      if (!matchesQuery(tokens, [thread.title, thread.project, thread.hint])) continue;
      items.push({
        key: `t:${thread.id}`,
        kind: 'thread',
        section: thread.section || 'Threads',
        label: thread.title,
        hint: thread.hint ?? thread.project ?? '',
        shortcutKeys: parseShortcutKeys(thread.shortcut),
        icon: thread.icon,
        run: thread.run || (() => onSelectThread?.(thread.id)),
      });
    }

    for (const project of projects) {
      if (!project) continue;
      const label = project.name || project.label || project.title || project.path || '';
      const hint = project.hint ?? (project.path && project.path !== label ? project.path : '');
      if (!matchesQuery(tokens, [label, project.path, hint, project.section])) continue;
      items.push({
        key: `p:${project.id ?? project.path ?? label}`,
        kind: 'project',
        section: project.section || 'Projects',
        label,
        hint,
        shortcutKeys: parseShortcutKeys(project.shortcut),
        icon: project.icon,
        run: project.run || (() => onSelectProject?.(project.id ?? project.path ?? project, project)),
      });
    }

    for (const bookmark of bookmarks) {
      if (!bookmark) continue;
      const label = bookmark.name || bookmark.label || bookmark.title || '';
      const hint = bookmark.hint ?? bookmark.command ?? bookmark.category ?? '';
      if (!matchesQuery(tokens, [label, bookmark.command, bookmark.category, hint, bookmark.section])) continue;
      items.push({
        key: `b:${bookmark.id ?? label}`,
        kind: 'bookmark',
        section: bookmark.section || 'Bookmarks',
        label,
        hint,
        shortcutKeys: parseShortcutKeys(bookmark.shortcut),
        icon: bookmark.icon,
        run: bookmark.run || (() => onSelectBookmark?.(bookmark.id ?? bookmark, bookmark)),
      });
    }

    for (const setting of settings) {
      if (!setting) continue;
      const label = setting.label || setting.name || setting.title || '';
      const rawHint = setting.hint ?? setting.description ?? '';
      const inferredShortcut = !setting.shortcut && looksLikeShortcut(rawHint) ? rawHint : null;
      const shortcutKeys = parseShortcutKeys(setting.shortcut || inferredShortcut);
      const displayHint = inferredShortcut ? '' : rawHint;
      if (!matchesQuery(tokens, [label, rawHint, setting.section, ...(setting.keywords || [])])) continue;
      items.push({
        key: `s:${setting.id ?? label}`,
        kind: 'settings',
        section: setting.section || 'Settings',
        label,
        hint: displayHint,
        shortcutKeys,
        icon: setting.icon,
        run: setting.run || (() => onSelectSetting?.(setting.id ?? setting, setting)),
      });
    }

    const limited = items.slice(0, LIMIT);
    const groupedMap = new Map();
    for (const item of limited) {
      const title = item.section;
      if (!groupedMap.has(title)) groupedMap.set(title, []);
      groupedMap.get(title).push(item);
    }

    const groupedSections = [];
    const orderedFlat = [];
    for (const [title, groupItems] of groupedMap.entries()) {
      const indexed = groupItems.map(item => {
        const flatIndex = orderedFlat.length;
        const entry = { ...item, flatIndex };
        orderedFlat.push(entry);
        return entry;
      });
      groupedSections.push({ title, items: indexed });
    }

    return { flatResults: orderedFlat, sections: groupedSections };
  }, [bookmarks, commands, onSelectBookmark, onSelectProject, onSelectSetting, onSelectThread, projects, query, settings, threads]);

  useEffect(() => { setIndex(0); }, [query]);

  const safeIndex = flatResults.length > 0 ? Math.min(index, flatResults.length - 1) : 0;

  useEffect(() => {
    if (!open || !keyboardSelection.current) return;
    keyboardSelection.current = false;
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [open, safeIndex]);

  if (!open) return null;

  const choose = result => {
    if (!result) return;
    onClose?.();
    result.run?.();
  };

  const keyDown = event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose?.();
    } else if (event.key === 'Tab') {
      event.preventDefault();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (flatResults.length === 0) return;
      keyboardSelection.current = true;
      setIndex(current => (current + 1) % flatResults.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (flatResults.length === 0) return;
      keyboardSelection.current = true;
      setIndex(current => (current - 1 + flatResults.length) % flatResults.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose(flatResults[safeIndex]);
    }
  };

  return (
    <div
      className="command-palette-backdrop"
      onPointerDown={event => { if (event.target === event.currentTarget) onClose?.(); }}
    >
      <div className="command-palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <div className="command-palette-header">
          <span className="command-palette-search-icon" aria-hidden="true">
            <PaletteIcon name="search" />
          </span>
          <input
            ref={input}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-label="Search commands and threads"
            aria-activedescendant={flatResults[safeIndex] ? `${listId}-${safeIndex}` : undefined}
            placeholder={placeholder}
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={keyDown}
          />
          <kbd className="command-palette-esc" aria-hidden="true">Esc</kbd>
        </div>

        <div ref={list} id={listId} className="command-palette-list" role="listbox" aria-label="Results">
          {sections.map((section, sectionIndex) => {
            const headingId = `${listId}-group-${sectionIndex}`;
            return (
              <div key={section.title} className="command-palette-group" role="group" aria-labelledby={headingId}>
                <div id={headingId} className="command-palette-section" role="presentation">{section.title}</div>
                {section.items.map(result => {
                  const selected = result.flatIndex === safeIndex;
                  return (
                    <div
                      key={result.key}
                      id={`${listId}-${result.flatIndex}`}
                      role="option"
                      aria-selected={selected}
                      className={`command-palette-item${selected ? ' selected' : ''}`}
                      onPointerMove={() => {
                        if (safeIndex !== result.flatIndex) {
                          keyboardSelection.current = false;
                          setIndex(result.flatIndex);
                        }
                      }}
                      onClick={() => choose(result)}
                    >
                      <span className="command-palette-item-main">
                        <span className="command-palette-icon" aria-hidden="true">{renderItemIcon(result)}</span>
                        <span className="command-palette-label">{result.label}</span>
                      </span>
                      {(result.hint || result.shortcutKeys.length > 0) && (
                        <span className="command-palette-meta">
                          {result.hint && <small className="command-palette-hint">{result.hint}</small>}
                          {result.shortcutKeys.length > 0 && (
                            <span className="command-palette-shortcut">
                              {result.shortcutKeys.map((keyLabel, keyIndex) => (
                                <kbd key={`${keyLabel}-${keyIndex}`}>{keyLabel}</kbd>
                              ))}
                            </span>
                          )}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
          {flatResults.length === 0 && (
            <div className="command-palette-empty" role="presentation">No matches</div>
          )}
        </div>

        <div className="command-palette-footer" aria-hidden="true">
          <span><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
          <span><kbd>↵</kbd> Select</span>
          <span><kbd>Esc</kbd> Close</span>
        </div>
      </div>
    </div>
  );
}
