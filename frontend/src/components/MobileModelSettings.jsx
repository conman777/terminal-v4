import { AgentModelPicker } from './AgentModelPicker';

export function MobileModelSettings({ agentId = 'codex', value, disabled, pending, error, onChange }) {
  return <AgentModelPicker compact composerTrigger agentId={agentId} syncSelection={false} value={value} disabled={disabled}
    pending={pending} settingsError={error} className="mobile-model-controls" onChange={onChange} />;
}
