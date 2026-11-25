import { apiFetch } from './api';

export async function recordThreadLineage(childId, parentId, kind, options = {}) {
  try {
    const response = await apiFetch('/api/thread-lineage', { method: 'PUT', body: { childId, parentId, kind, ...options } });
    return response.ok === true;
  } catch {
    return false;
  }
}
