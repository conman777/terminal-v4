import { useMemo } from 'react';
import { filterReadyAiOptions } from '../utils/aiProviders';
import { useCatalogAgents } from './useCatalogAgents';

export function useReadyAiOptions(aiOptions, selectedId) {
  const catalogAgents = useCatalogAgents();
  return useMemo(() => filterReadyAiOptions(aiOptions, catalogAgents, selectedId), [aiOptions, catalogAgents, selectedId]);
}
