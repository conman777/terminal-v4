import { useEffect, useState } from 'react';
import { apiFetch } from '../utils/api';

export const isOfficeDocument = path => /\.(?:doc|xls|ppt)[xm]$/i.test(path);
const notText = 'Only UTF-8 text can be previewed. Download this file to open it.';

async function readText(path, size, signal) {
  const office = isOfficeDocument(path);
  const limit = office ? 12 : 1;
  const maxBytes = limit * 1024 * 1024;
  const tooLarge = 'Preview is limited to ' + limit + ' MiB. Download the file to read it.';
  if (size > maxBytes) throw new Error(tooLarge);
  const response = await apiFetch('/api/files/download?path=' + encodeURIComponent(path), { cache: 'no-store', signal });
  if (!response.ok || !response.body) throw new Error('Could not read this file. Refresh Files and try again.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let length = 0;
  let text = '';
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw new Error(tooLarge);
      if (office) { chunks.push(value); continue; }
      if (value.includes(0)) throw new Error(notText);
      text += decoder.decode(value, { stream: true });
    }
    if (!office) return text + decoder.decode();
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const { officePreview } = await import('../utils/officePreview');
    signal.throwIfAborted();
    return officePreview(path, bytes);
  } catch (error) {
    reader.cancel().catch(() => {});
    throw !office && error instanceof TypeError ? new Error(notText) : error;
  }
}

export function FileTextContents({ path, size }) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    readText(path, size, signal).then(text => {
      if (!signal.aborted) setResult({ text });
    }).catch(error => {
      if (!signal.aborted) setResult({ error: error.message });
    });
    return () => controller.abort();
  }, [path, size]);

  if (!result) return <p role="status">Opening file…</p>;
  if (result.error) return <p role="alert">{result.error}</p>;
  if (isOfficeDocument(path)) return <>
    <small>Text preview only. Macros, formulas and links are inactive.</small>
    <pre tabIndex={0} className="file-manager-text-preview">{result.text || 'No readable text found.'}</pre>
  </>;
  if (!result.text) return <p>This file is empty.</p>;
  return <pre tabIndex={0} className="file-manager-text-preview">{result.text}</pre>;
}
