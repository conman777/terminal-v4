import { AgentModelPicker } from './AgentModelPicker';
import { ModelSettingsPopover } from './ModelSettingsPopover';
import { getAiDisplayLabel } from '../utils/aiProviders';

export function MobileModelSettings({ agentId = 'codex', value, disabled, pending, error, onChange }) {
  const providerLabel = agentId === 'claude' ? 'Claude' : agentId === 'codex' ? 'Codex' : getAiDisplayLabel(agentId) || agentId;
  return <ModelSettingsPopover value={value} providerLabel={providerLabel} mark={(providerLabel || 'A')[0].toUpperCase()} pending={pending} error={error} className="mobile-model-controls" triggerClassName="mobile-model-trigger">
    <AgentModelPicker agentId={agentId} menuControls syncSelection={false} value={value} disabled={disabled} onChange={onChange} />
  </ModelSettingsPopover>;
}
