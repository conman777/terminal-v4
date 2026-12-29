import { useState } from 'react';
import { buildThreadHandoff } from '../utils/nativeHandoff';
import { stripOrchestraInstructions } from '../utils/orchestraMode';
import { redactSecrets } from './composer-context/composerContext';

export function ThreadHandoff({ messages, sourceLabel }) {
  const [text, setText] = useState(null);
  const [status, setStatus] = useState('');
  function prepare() {
    const visible = messages.filter(message => typeof message.content === 'string' && ['user', 'assistant'].includes(message.role))
      .map(({ role, content }) => ({ role, content: redactSecrets(stripOrchestraInstructions(content)) }));
    setText(buildThreadHandoff({ sourceLabel, messages: visible }));
    setStatus('');
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setStatus('Copied. Paste into the destination thread.');
    } catch {
      setStatus('Clipboard unavailable. Select the text and copy manually.');
    }
  }
  if (text === null) return <button type="button" className="thread-details-row" onClick={prepare}>Prepare handoff</button>;
  return <section className="thread-handoff">
    <label>Review text before copying
      <textarea rows={6} value={text} onChange={event => { setText(event.target.value); setStatus(''); }} />
    </label>
    <small>Remove private information. Only this text goes to the clipboard. Files and unsent drafts stay here.</small>
    <div>
      <button type="button" disabled={!text.trim()} onClick={copy}>Copy handoff</button>
      <button type="button" onClick={() => setText(null)}>Cancel</button>
    </div>
    {status && <span role="status">{status}</span>}
  </section>;
}
