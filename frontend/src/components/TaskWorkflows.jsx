import { useState } from 'react';
import { getEnvironmentStorage } from '../utils/remoteEnvironments';

const examples = [
  { name: 'Daily project check', prompt: 'Review recent changes in this project. Run the relevant local tests. Report any failures, how to reproduce them and the next step in plain language. Do not edit source files, deploy or publish anything.' },
  { name: 'Review before release', prompt: 'Review the current changes for regressions and missing tests. List blockers first, with file locations and concrete checks. Finish with a release recommendation. Do not change files or publish anything.' },
  { name: 'Storage review', prompt: 'Measure this project’s largest folders. Separate generated files from source and user data. Estimate the space each cleanup option would recover and explain its risks. Do not delete or change anything.' },
];

const validText = (text, max) => typeof text === 'string' && text.trim() && text.length <= max && !text.includes('\0');
const validWorkflow = item => validText(item?.name, 80) && validText(item.prompt, 32000)
  && validText(item.provider, 200) && (item.model === null || validText(item.model, 200));

function readWorkflows(key) {
  try {
    const raw = getEnvironmentStorage().getItem(key);
    const items = raw === null ? [] : JSON.parse(raw);
    if (Array.isArray(items) && items.every(validWorkflow)) return { items, raw };
  } catch { /* Leave the original data in place. */ }
  return { items: [], error: 'Could not read workflows on this device. You can still queue tasks.' };
}

export function TaskWorkflows({ input, pending, onLoad, onSave }) {
  const key = 'taskWorkflows:v1:' + input.workspacePath;
  const [library, setLibrary] = useState(() => readWorkflows(key));
  const [choice, setChoice] = useState('');
  const [loaded, setLoaded] = useState(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const { prompt, provider, model } = input;
  const draft = { name: name.trim(), prompt, provider, model };
  const updating = loaded && loaded.name === draft.name;
  const selected = library.items.find(item => 'saved:' + item.name === choice)
    || examples.find(item => 'example:' + item.name === choice);

  function load() {
    setError('');
    setNotice('');
    if (prompt && prompt !== selected.prompt && !window.confirm('Replace your current task draft with this workflow?')) return;
    setName(selected.name);
    setLoaded(selected.provider ? selected : null);
    onLoad(selected);
  }

  function save(remove) {
    setError('');
    setNotice('');
    if (remove && !window.confirm('Remove “' + loaded.name + '” from this browser? Existing schedules will keep running.')) return;
    if (!remove && library.items.some(item => (!updating || item !== loaded) && item.name.toLowerCase() === draft.name.toLowerCase())) {
      setError('That name is already in use. Load the saved workflow to edit it or use a different name.');
      return;
    }
    const items = remove ? library.items.filter(item => item !== loaded)
      : updating ? library.items.map(item => item === loaded ? draft : item) : [...library.items, draft];
    try {
      const storage = getEnvironmentStorage();
      if (storage.getItem(key) !== library.raw) {
        setError('Workflows changed in another tab. Reopen Tasks to see the latest version.');
        return;
      }
      const raw = JSON.stringify(items);
      storage.setItem(key, raw);
      setLibrary({ items, raw });
    } catch {
      setError('Could not save workflows on this device. Your task draft is still here.');
      return;
    }
    setChoice(remove ? '' : 'saved:' + draft.name);
    setName(remove ? '' : draft.name);
    setLoaded(remove ? null : draft);
    if (!remove) onSave(draft.name);
    setNotice(remove ? 'Workflow removed. Existing schedules are unchanged.' : 'Workflow saved. Existing schedules are unchanged.');
  }

  return <div className="workspace-workflows">
    <div className="workspace-workflow-row">
      <label>Workflow<select value={choice} onChange={event => { setChoice(event.target.value); setError(''); setNotice(''); }}>
        <option value="">Choose a workflow…</option>
        {library.items.length > 0 && <optgroup label="Saved in this browser">
          {library.items.map(item => <option key={item.name} value={'saved:' + item.name}>{item.name}</option>)}
        </optgroup>}
        <optgroup label="Examples">
          {examples.map(item => <option key={item.name} value={'example:' + item.name}>{item.name}</option>)}
        </optgroup>
      </select></label>
      <button type="button" disabled={pending || !selected} onClick={load}>Load workflow</button>
    </div>
    <details>
      <summary>{loaded ? 'Manage “' + loaded.name + '”' : 'Save as workflow'}</summary>
      <div className="workspace-workflow-row">
        <label>Workflow name<input value={name} maxLength={80} placeholder="Name this workflow" onChange={event => { setName(event.target.value); setNotice(''); setError(''); }} /></label>
        <button type="button" disabled={pending || !!library.error || !validWorkflow(draft)} onClick={() => save(false)}>{updating ? 'Update workflow' : loaded ? 'Save a copy' : 'Save workflow'}</button>
      </div>
      {!prompt.trim() && <small>Enter a task prompt above to save this workflow.</small>}
      <small>Save the prompt, agent and model for this project in this browser. Leave out secrets.</small>
      {loaded && <button type="button" disabled={pending} onClick={() => save(true)}>Remove “{loaded.name}”</button>}
    </details>
    {library.error || error ? <p role="alert">{library.error || error}</p> : notice && <small role="status">{notice}</small>}
  </div>;
}
