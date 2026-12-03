import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../utils/api';
import { browserPickChipOf, browserPickImageName, browserPickPictures, takeBrowserPickImage } from '../utils/browserPick';

const IMAGE_BYTES = 8 * 1024 * 1024;
const PNG = [137, 80, 78, 71, 13, 10, 26, 10];
// Each chip's picture is attached, and each image removed, at most once per page load: removing
// the image alone sticks, and a failed step is never retried in a loop.
const tried = new Set();
const removed = new Set();

async function pictureFile(chipId, path) {
  const name = browserPickImageName(chipId);
  const kept = takeBrowserPickImage(chipId);
  if (kept) return new File([kept], name, { type: 'image/png' });
  try {
    const response = await apiFetch(`/api/files/download?path=${encodeURIComponent(path)}`);
    if (!response.ok) return null;
    if (Number(response.headers?.get?.('content-length')) > IMAGE_BYTES) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > IMAGE_BYTES || !PNG.every((byte, index) => bytes[index] === byte)) return null;
    return new File([bytes], name, { type: 'image/png' });
  } catch { return null; }
}

/**
 * Keeps a V4 thread's attached pictures in step with the Browser chips in its draft: a chip's
 * picture is attached when the chip is there (after a reload or a new thread too) and removed
 * with the chip. `enabled` must be false while a send is pending.
 */
export function useBrowserPickImages({ sessionId, text, items, enabled, addFiles, removeImage }) {
  const actions = useRef({ addFiles, removeImage });
  actions.current = { addFiles, removeImage };
  const busy = useRef(false);
  // Only a chip this composer saw and then lost takes its picture with it, so a draft that is
  // still loading (or briefly empty) never strips pictures.
  const seen = useRef(new Set());
  const [round, setRound] = useState(0);
  const pictures = browserPickPictures(text);
  const wantedKey = pictures.map(picture => `${picture.chipId}:${picture.path}`).join('\n');
  const attached = (Array.isArray(items) ? items : []).flatMap(item => {
    const chipId = browserPickChipOf(item?.name);
    return chipId ? [{ localId: item.localId, chipId }] : [];
  });
  const attachedKey = attached.map(item => `${item.localId}:${item.chipId}`).join('\n');
  useEffect(() => {
    const wanted = new Map(wantedKey ? wantedKey.split('\n').map(line => line.split(/:(.*)/s).slice(0, 2)) : []);
    wanted.forEach((_, chipId) => seen.current.add(`${sessionId}:${chipId}`));
    if (!sessionId || !enabled || busy.current) return undefined;
    const have = attachedKey ? attachedKey.split('\n').map(line => { const [localId, chipId] = line.split(/:(.*)/s); return { localId, chipId }; }) : [];
    const stale = have.filter(item => !wanted.has(item.chipId) && seen.current.has(`${sessionId}:${item.chipId}`) && !removed.has(`${sessionId}:${item.localId}`));
    const missing = [...wanted].filter(([chipId]) => !have.some(item => item.chipId === chipId) && !tried.has(`${sessionId}:${chipId}`));
    if (!stale.length && !missing.length) return undefined;
    missing.forEach(([chipId]) => tried.add(`${sessionId}:${chipId}`));
    stale.forEach(item => removed.add(`${sessionId}:${item.localId}`));
    busy.current = true;
    let live = true;
    void (async () => {
      try {
        for (const item of stale) await actions.current.removeImage(item.localId);
        const files = (await Promise.all(missing.map(([chipId, path]) => pictureFile(chipId, path)))).filter(Boolean);
        if (files.length) await actions.current.addFiles(files);
      } finally {
        busy.current = false;
        if (live) setRound(value => value + 1);
      }
    })();
    return () => { live = false; };
  }, [sessionId, enabled, wantedKey, attachedKey, round]);
}
