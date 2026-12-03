import { useRef } from 'react';
import { BrowserIcon } from './BrowserIcons';

export const BROWSER_DEVICES = [
  { name: 'iphone-15', label: 'iPhone 15', width: 393 },
  { name: 'iphone-se', label: 'iPhone SE', width: 375 },
  { name: 'ipad', label: 'iPad', width: 820 },
  { name: 'desktop', label: 'Desktop', width: 1280 },
];

export function browserDeviceLabel(view) {
  return BROWSER_DEVICES.find(device => device.name === view?.name)?.label || 'Fit to panel';
}

/** "View as": phone, tablet and desktop sizes, Rotate, Fit to panel and Open in Safari. */
export default function BrowserViewMenu({ view, disabled, blockedReason, onChoose, phonePort, onOpenOnPhone }) {
  const menu = useRef(null);
  const current = view?.name || 'fit';
  const close = () => { if (menu.current) menu.current.open = false; };
  const choose = (name, rotated = false) => { close(); onChoose(name, rotated); };
  return <details ref={menu} className="workspace-browser-actions workspace-browser-view"
    onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); close(); event.currentTarget.querySelector('summary')?.focus(); } }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}>
    <summary title={`View as: ${browserDeviceLabel(view)}`} data-active={current !== 'fit' ? 'true' : undefined}>
      <BrowserIcon name="phone" /><span className="workspace-browser-sr-only">View as: {browserDeviceLabel(view)}</span>
    </summary>
    <div className="workspace-browser-menu workspace-browser-view-menu" role="group" aria-label="View as">
      <p className="workspace-browser-menu-heading">View as</p>
      {blockedReason && <p className="workspace-browser-menu-note">{blockedReason}</p>}
      {BROWSER_DEVICES.map(device => <button type="button" key={device.name} className="workspace-browser-view-option" aria-label={`${device.label}, ${device.width} wide`} aria-pressed={current === device.name} disabled={disabled} onClick={() => choose(device.name)}>
        <span>{device.label}</span><small>{device.width}</small>
      </button>)}
      <button type="button" className="workspace-browser-view-option" aria-pressed={current === 'fit'} disabled={disabled} onClick={() => choose('fit')}><span>Fit to panel</span><small /></button>
      <button type="button" className="workspace-browser-view-option" disabled={disabled || current === 'fit'} onClick={() => choose(current, !view?.rotated)}>
        <span>Rotate</span><small><BrowserIcon name="rotate" size={14} /></small>
      </button>
      {phonePort && <>
        <hr />
        <button type="button" className="workspace-browser-view-option" aria-label="Open in Safari on your phone" onClick={() => { close(); onOpenOnPhone(); }}><span>Open in Safari</span><small>Phone</small></button>
      </>}
    </div>
  </details>;
}
