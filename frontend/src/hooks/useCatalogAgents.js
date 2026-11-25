import { useEffect, useState } from 'react';
import { apiFetch } from '../utils/api';
import { subscribeCatalogUpdated } from '../utils/catalogEvents';

export function useCatalogAgents() {
  const [catalogAgents, setCatalogAgents] = useState(null);

  useEffect(() => {
    let controller = null;
    const load = () => {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      apiFetch('/api/agent/catalog', { signal: current.signal })
        .then(response => (response.ok ? response.json() : null))
        .then(catalog => { if (!current.signal.aborted && Array.isArray(catalog?.agents)) setCatalogAgents(catalog.agents); })
        .catch(() => { /* Without a catalog the full menu stays available. */ });
    };
    load();
    const unsubscribe = subscribeCatalogUpdated(load);
    return () => { unsubscribe(); controller?.abort(); };
  }, []);

  return catalogAgents;
}
