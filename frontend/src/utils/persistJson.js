// Storage can be full, disabled or blocked; a failed write must never break the state update that asked for it.
export function persistJson(storage, key, value) {
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
