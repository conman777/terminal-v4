import { useState } from 'react';
import { teamModelOptions } from './OrchestraTeamPicker';
import { normalizeTeam, TEST_PLAN_PREFIX } from '../utils/orchestraTeam';

const BATCH_SIZE = 10;
const journeys = ['first visit', 'primary action', 'navigation', 'editing', 'search', 'error recovery', 'persistence', 'settings', 'cancel and retry', 'accessibility'];
const conditions = ['new user', 'returning user', 'keyboard only', 'narrow viewport', 'empty state', 'long text', 'repeated actions', 'reload', 'back navigation', 'interrupted input'];

export function OrchestraTestPlanner({ agents, members, selection, agentId, onPrepare, prepared, disabled }) {
  const [total, setTotal] = useState(5);
  const [batch, setBatch] = useState(1);
  const [device, setDevice] = useState('Mixed');
  const start = (batch - 1) * BATCH_SIZE;
  const end = Math.min(start + BATCH_SIZE, total);
  const options = teamModelOptions(agents);
  const model = options.find(option => option.agentId === agentId && option.model === selection?.model);
  const team = normalizeTeam({ members });
  const prepare = () => {
    const assignments = Array.from({ length: end - start }, (_, i) => {
      const viewport = device === 'Mixed' ? ['Desktop 1440×900', 'Phone 390×844', 'Tablet 768×1024'][i % 3] : device;
      return (start + i + 1) + '. ' + journeys[i] + ' · ' + conditions[batch - 1] + ' · ' + viewport;
    });
    const prompt = [
      TEST_PLAN_PREFIX + (start + 1) + '–' + end + ' of ' + total,
      'Propose ' + assignments.length + ' separate tasks for this batch only, one independent tester per journey. Use the selected builders in rotation. Give each a unique, concrete interaction in this app. Keep the journey numbers.',
      ...assignments,
      'Use the running local test app only, with separate disposable sessions. Ask for the test URL if unknown. Do not edit code, access real accounts or make external changes. Use a real browser. If browser access or the requested viewport is unavailable, report BLOCKED.',
      'In every task brief require the first reply line to use exactly QA PASS | short result, QA ISSUE | short symptom or QA BLOCKED | reason. Follow with actual actions, expected and observed behavior, viewport and screenshot reference when available. Never count source inspection as a pass. Consolidate duplicate issues by symptom and list affected journey numbers. Do not fix anything.',
    ].join('\n');
    onPrepare(prompt, team ? null : [{ role: 'builder', agentId, model: model.model, label: model.label, reasoning: selection?.reasoning || '' }, ...members.filter(member => member.role === 'reviewer')]);
  };
  return <details className="orc-test-planner">
    <summary>Test my application</summary>
    <div>
      <label>Total journeys<select value={total} onChange={event => { setTotal(Number(event.target.value)); setBatch(1); }}>
        {[5, 10, 25, 100].map(value => <option key={value}>{value}</option>)}
      </select></label>
      <label>Test batch<select value={batch} onChange={event => setBatch(Number(event.target.value))}>
        {Array.from({ length: Math.ceil(total / BATCH_SIZE) }, (_, i) => <option key={i} value={i + 1}>{i * BATCH_SIZE + 1}–{Math.min(total, (i + 1) * BATCH_SIZE)}</option>)}
      </select></label>
      <label>Device<select value={device} onChange={event => setDevice(event.target.value)}>
        {['Mixed', 'Phone 390×844', 'Tablet 768×1024', 'Desktop 1440×900'].map(value => <option key={value}>{value}</option>)}
      </select></label>
      <button type="button" className="orc-btn" disabled={prepared || disabled || (!team && !model)} onClick={prepare}>Prepare draft</button>
    </div>
    <p>{prepared && 'Batch added. Edit the draft above or clear it to choose another batch. '}Review and start each batch separately. Include a local test URL in your draft. {team ? 'Uses the team above.' : model ? 'Adds ' + model.label + ' as a builder.' : 'Select a builder first.'} Provider charges may apply when you start.</p>
  </details>;
}
