import { isConversationAgent } from '../utils/agentLauncher';
import { MAX_TEAM_BUILDERS, teamMemberLabel } from '../utils/orchestraTeam';
import { ComposerPicker } from './ComposerPicker';

export function teamModelOptions(agents) {
  return (agents || []).filter(agent => agent.available === true && isConversationAgent(agent))
    .flatMap(agent => (agent.models || []).filter(model => model.available !== false).map(model => ({
      value: `${agent.id}\n${model.id}`, label: teamMemberLabel(agent, model), agentId: agent.id, model: model.id,
    })));
}

// Picks the agents the lead hands tasks to. The lead is the agent and model chosen beside it.
export function OrchestraTeamPicker({ agents, members, onChange, disabled = false, maxBuilders = MAX_TEAM_BUILDERS }) {
  const options = teamModelOptions(agents);
  const builders = members.filter(member => member.role === 'builder');
  const reviewer = members.find(member => member.role === 'reviewer');
  const memberFrom = (value, role) => {
    const option = options.find(item => item.value === value);
    return option ? { role, agentId: option.agentId, model: option.model, label: option.label } : null;
  };
  const addBuilder = value => {
    const builder = memberFrom(value, 'builder');
    if (builder) onChange([...builders, builder, ...(reviewer ? [reviewer] : [])]);
  };
  const removeBuilder = index => onChange([...builders.filter((_, position) => position !== index), ...(reviewer ? [reviewer] : [])]);
  const chooseReviewer = value => {
    const next = value === 'none' ? null : memberFrom(value, 'reviewer');
    onChange([...builders, ...(next ? [next] : [])]);
  };

  return <div className="orchestra-team" role="group" aria-label="Orchestra team">
    <span className="orchestra-team-label">Builders</span>
    {builders.length ? <ul className="orchestra-team-members">
      {builders.map((member, index) => <li key={`${member.agentId}:${member.model}:${index}`} className="orchestra-team-chip">
        {member.label}
        <button type="button" disabled={disabled} aria-label={`Remove ${member.label}`} onClick={() => removeBuilder(index)}>×</button>
      </li>)}
    </ul> : <span className="orchestra-team-empty">No builders: the lead does the work itself</span>}
    {builders.length < maxBuilders && <ComposerPicker label="Add a builder" menuTitle="Add a builder" value="" placeholder="+ Builder"
      disabled={disabled || !options.length} options={options} onChange={addBuilder} className="orchestra-team-add" />}
    <span className="orchestra-team-group">
      <span className="orchestra-team-label">Reviewer</span>
      <ComposerPicker label="Reviewer" value={reviewer ? `${reviewer.agentId}\n${reviewer.model}` : 'none'} disabled={disabled}
        options={[{ value: 'none', label: 'None' }, ...options]} onChange={chooseReviewer} className="orchestra-team-reviewer" />
    </span>
  </div>;
}
