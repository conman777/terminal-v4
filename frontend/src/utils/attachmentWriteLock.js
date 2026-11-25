let opening = null;

function database() {
  if (!globalThis.indexedDB) return Promise.reject(new Error('File selection coordination is unavailable.'));
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => fail('File selection coordination open timed out.'), 10000);
    const fail = message => {
      if (settled) return;
      settled = true; clearTimeout(timeout); reject(new Error(message));
    };
    let request;
    try { request = globalThis.indexedDB.open('terminal-v4-file-selection-lock', 1); }
    catch { fail('File selection coordination is unavailable.'); return; }
    request.onupgradeneeded = () => { if (!settled) request.result.createObjectStore('lock'); };
    request.onerror = () => fail('File selection coordination is unavailable.');
    request.onblocked = () => fail('File selection coordination is blocked by another tab.');
    request.onsuccess = () => {
      const db = request.result;
      if (settled) { db.close(); return; }
      settled = true; clearTimeout(timeout);
      db.onclose = () => { opening = null; };
      db.onversionchange = () => { db.close(); opening = null; };
      resolve(db);
    };
  }).catch(error => { opening = null; throw error; });
  return opening;
}

export async function withAttachmentWriteLock(action) {
  const db = await database();
  return new Promise((resolve, reject) => {
    let result, failure;
    // A caller's own exception aborts the transaction but says nothing about the shared connection.
    let callerFailed = false;
    let transaction;
    try { transaction = db.transaction('lock', 'readwrite'); }
    catch (error) { opening = null; db.close(); reject(error); return; }
    const timeout = setTimeout(() => {
      failure = new Error('File selection coordination timed out.');
      try { transaction.abort(); } catch { /* The transaction already finished. */ }
    }, 10000);
    transaction.oncomplete = () => { clearTimeout(timeout); resolve(result); };
    transaction.onabort = () => { clearTimeout(timeout); if (!callerFailed) { opening = null; db.close(); } reject(failure || new Error('File selection coordination failed.')); };
    const request = transaction.objectStore('lock').get('selection');
    request.onsuccess = () => {
      try {
        result = action();
        if (result && typeof result.then === 'function') throw new Error('File selection operation must be synchronous.');
      } catch (error) {
        failure = error; callerFailed = true;
        transaction.abort();
      }
    };
  });
}
