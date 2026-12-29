import { apiFetch } from './api';

const limit = 16 * 1024 * 1024;
const tooLarge = 'Copy file supports up to 16 MiB. Use Download for larger files.';

export function canCopyDesktopFile() {
  return typeof window.__TAURI_INTERNALS__?.invoke === 'function';
}

export async function copyDesktopFile(path, item, signal) {
  if (item.size > limit) throw new Error(tooLarge);
  const response = await apiFetch('/api/files/download?path=' + encodeURIComponent(path), { cache: 'no-store', signal });
  if (!response.ok || !response.body) throw new Error('Could not read this file. Refresh Files and try again.');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error(tooLarge);
      chunks.push(value);
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  signal.throwIfAborted();
  await window.__TAURI_INTERNALS__.invoke('copy_file', bytes, {
    headers: { 'x-file-name': encodeURIComponent(item.name) },
  });
}
