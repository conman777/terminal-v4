import { useId, useLayoutEffect, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { isLoopbackHostname, resolveHomeApiUrl } from '../utils/apiBase';
import { captureAuthScope, isAuthScopeCurrent } from '../utils/auth';
import './ComposerSecrets.css';

// An unquoted reference can contain spaces. Hide up to the next quote or line break.
const reference = /\bop:\/\/[^"'\x60\r\n]*/gi;
const startsReference = value => /^op:\/\//i.test(value.trim());
const credential = /(?:sk-(?:proj-|ant-)?|gsk_|gh[pousr]_|github_pat_|xai-|AIza|npm_|xox[baprs]-)[A-Za-z0-9_=-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}/g;
const assignment = /(\b[A-Za-z0-9_]{0,80}(?:API_KEY|TOKEN|PASSWORD|SECRET)\s*=\s*)(["'])([^"'\r\n]+)\2|(\b[A-Za-z0-9_]{0,80}(?:API_KEY|TOKEN|PASSWORD|SECRET)\s*=\s*|\bBearer[ \t]+)([^\s"'&;,]{8,})/gi;

export function reviewSecrets(text) {
  if (typeof text !== 'string') return null;
  const command = text.match(/^\s*\/secret(?:\s+([\s\S]*))?$/i);
  if (command) return { values: [command[1] || ''], redacted: null };
  const keys = new Set();
  const mask = value => {
    if (value === '[redacted]') return value;
    if (keys.size < 20) keys.add(value);
    return '[redacted]';
  };
  const redacted = text.replace(reference, mask).replace(assignment, (_, prefix, quote, quoted, plain, value) =>
    prefix ? prefix + quote + mask(quoted) + quote : plain + mask(value)
  ).replace(credential, mask);
  return keys.size ? { values: [...keys], redacted } : null;
}

function secureOrigin(url) {
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHostname(url.hostname));
}

function VaultEntry({ index, value, auth }) {
  const nameRef = useRef(null);
  const valueRef = useRef(null);
  const [status, setStatus] = useState('');
  const [isReference, setIsReference] = useState(startsReference(value));
  const locked = status === 'Saving…' || status === 'Saved';
  useLayoutEffect(() => { valueRef.current.value = value; }, [value]);
  async function save(event) {
    event.preventDefault();
    const keyName = nameRef.current.value.trim();
    const keyValue = valueRef.current.value;
    if (!keyName || !keyValue || locked) return;
    if (!/^[a-z][a-z0-9_.-]{0,99}$/i.test(keyName) || reviewSecrets(keyName) || keyName === keyValue) {
      setStatus('Choose a public label starting with a letter, such as SERVICE_TOKEN.');
      return;
    }
    if (startsReference(keyValue)) {
      const parts = keyValue.trim().slice(5).split('?')[0].split('/');
      if (![3, 4].includes(parts.length) || parts.some(part => !part.trim()) || /[\r\n]/.test(keyValue)) {
        setStatus('Use op://vault/item/field or op://vault/item/section/field.');
        return;
      }
    }
    if (!secureOrigin(window.location) || !secureOrigin(new URL(resolveHomeApiUrl('/api/vault'), window.location.origin))) {
      setStatus('Use HTTPS or a local connection to save secrets.');
      return;
    }
    if (!isAuthScopeCurrent(auth)) { setStatus('Account changed. Reopen this dialog.'); return; }
    setStatus('Saving…');
    try {
      const response = await apiFetch('/api/vault', {
        home: true, method: 'POST', redirect: 'error', body: { keyName, keyValue: startsReference(keyValue) ? keyValue.trim() : keyValue },
      });
      if (!response.ok) throw new Error();
      if (valueRef.current) valueRef.current.value = '';
      setStatus('Saved');
    } catch {
      setStatus('Could not confirm the save. Check your vault before retrying.');
    }
  }
  return <form autoComplete="off" onSubmit={save}>
    <input aria-label={`Secret name ${index + 1}`} placeholder="Public name" required disabled={locked} maxLength={100} ref={nameRef} />
    <input aria-label={`Secret value ${index + 1}`} type="password" placeholder="Secret or op://…" onChange={event => { setIsReference(startsReference(event.target.value)); setStatus(''); }} autoComplete="new-password" required disabled={locked} maxLength={10000} ref={valueRef} />
    <button disabled={locked} type="submit">Save to vault</button>
    {isReference && <span>1Password reference only. V4 stores the address without fetching its value.</span>}
    {status && <span role={locked ? 'status' : 'alert'}>{status}</span>}
  </form>;
}

export function ComposerSecrets({ review, onClose, onInsert }) {
  const dialog = useRef(null);
  const title = useId();
  const [auth] = useState(captureAuthScope);
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal?.();
    return () => node.close?.();
  }, []);
  return <dialog className="composer-secrets" ref={dialog} aria-labelledby={title} onCancel={onClose}
    onKeyDown={event => event.stopPropagation()}>
    <h2 id={title}>{review.redacted === null ? 'Save a secret' : 'Review possible secrets'}</h2>
    <p>Save to the encrypted home server vault. Agents won’t receive these values. Names are visible in Settings. Paste a 1Password reference (op://) on its own or in quotes.</p>
    {review.values.length === 20 && <p>Only the first 20 distinct values are listed.</p>}
    {review.redacted !== null && <p>Check the redacted draft before sending. Some formats may go undetected.</p>}
    {review.values.map((value, index) => <VaultEntry key={index} index={index} value={value} auth={auth} />)}
    <footer>
      <button type="button" onClick={onClose}>Close</button>
      {review.redacted !== null && <button type="button" onClick={onInsert}>Insert redacted text</button>}
    </footer>
  </dialog>;
}
