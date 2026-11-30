import { useMinuteTick } from '../hooks/useMinuteTick';
import { isMacPlatform } from '../utils/keybindings';
import { abbreviateCount } from '../utils/appCards';
import { describeDiffCounts, describePullRequest, formatWorkingDuration, threadProvider } from '../utils/threadRowInfo';
import './ThreadRowMeta.css';

const svg = { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };
const PROVIDER_GLYPHS = {
  claude: <svg {...svg}><path d="M8 2v12M2 8h12M3.8 3.8l8.4 8.4M12.2 3.8l-8.4 8.4" /></svg>,
  codex: <svg {...svg}><path d="M8 1.8 13.4 5v6L8 14.2 2.6 11V5Z" /><path d="m6 6.6 2 1.4-2 1.4M8.8 10h1.6" /></svg>,
  v4: <svg {...svg}><path d="m3 3.5 5 9 5-9" /></svg>,
  other: <svg {...svg}><rect x="3" y="4.5" width="10" height="8" rx="2.5" /><path d="M8 4.5V2.5M6 8.5h.01M10 8.5h.01" /></svg>,
  terminal: <svg {...svg}><path d="m3.5 5 3 3-3 3M8.5 11.5h4" /></svg>,
};

// `decorative` keeps the mark out of a surrounding button's accessible name.
export function ThreadProviderMark({ session, decorative = false }) {
  const provider = threadProvider(session);
  const label = decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': provider.label };
  return <span className={`thread-provider-mark thread-provider-${provider.id}`} {...label} title={provider.label}>
    {PROVIDER_GLYPHS[provider.id]}
  </span>;
}

// Mounted only for busy rows, so the shared clock runs only while something is working.
export function WorkingDuration({ since }) {
  const now = useMinuteTick();
  const label = since > 0 ? formatWorkingDuration(Math.max(now, Date.now()) - since) : '';
  return label ? <span className="thread-working-duration">{label}</span> : null;
}

export function workingLabel(since, now = Date.now()) {
  const duration = since > 0 ? formatWorkingDuration(now - since) : '';
  return duration ? `Working for ${duration}` : 'Working';
}

const PR_ICON = <svg {...svg} width="11" height="11"><circle cx="4.5" cy="3.5" r="1.6" /><circle cx="4.5" cy="12.5" r="1.6" /><circle cx="11.5" cy="12.5" r="1.6" /><path d="M4.5 5.1v5.8M11.5 10.9V6.5A2 2 0 0 0 9.5 4.5H7.5M9 3l-1.5 1.5L9 6" /></svg>;

// `linked={false}` for chips inside another control (a link can't sit inside a button).
export function PullRequestChip({ pullRequest, linked = true }) {
  const info = describePullRequest(pullRequest);
  if (!info) return null;
  const safeUrl = linked && typeof pullRequest.url === 'string' && /^https:\/\//.test(pullRequest.url) ? pullRequest.url : null;
  const content = <>{PR_ICON}<span>{info.label}</span>{info.tone === 'failing' && <span className="thread-pr-failing" aria-hidden="true">×</span>}</>;
  return safeUrl
    ? <a className={`thread-pr-chip tone-${info.tone}`} href={safeUrl} target="_blank" rel="noreferrer" title={info.title} aria-label={info.title} onClick={event => event.stopPropagation()}>{content}</a>
    : <span className={`thread-pr-chip tone-${info.tone}`} role="img" title={info.title} aria-label={info.title}>{content}</span>;
}

export function DiffCounts({ diff }) {
  const info = describeDiffCounts(diff);
  if (!info) return null;
  return <span className="thread-diff-counts" role="img" title={info.title} aria-label={info.title}>
    <span className="thread-diff-added">+{abbreviateCount(info.added)}</span>
    <span className="thread-diff-removed">−{abbreviateCount(info.removed)}</span>
  </span>;
}

export function JumpHint({ index }) {
  return <kbd className="thread-jump-hint" aria-hidden="true">{`${isMacPlatform() ? '⌘' : 'Ctrl '}${index + 1}`}</kbd>;
}
