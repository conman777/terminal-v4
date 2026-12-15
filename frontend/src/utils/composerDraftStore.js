import { createUuid } from './createUuid';
import { getActiveEnvironment, getEnvironmentCacheScope, getEnvironmentSignal, getEnvironmentStorage } from './remoteEnvironments';
import { fetchServerDraft, isComposerDraftSyncEnabled, putServerDraft, watchComposerDraftVisibility } from './composerDraftSync';
import { isStructuredSessionId } from './structuredSessions';
import { resolveHomeApiUrl } from './apiBase';
import { cloneImageAttachments, sameImageInput } from './userImageInput';
import { createUserImageDraftStore } from './userImageDraftStore';

const stores = new WeakMap();
const textEncoder = new TextEncoder();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_RECORD_BYTES = 1_000_000;
const STORAGE_PERSIST_DEBOUNCE_MS = 250;
const SAVE_ERROR = 'This draft could not be saved on this device. Your text was kept. Free local storage and retry before sending.';
const CHANGED_ERROR = 'A newer saved draft or request was found. Your local text was kept. Review the pending request before retrying.';
const emptySnapshot = Object.freeze({ text: '', revision: '', pending: null, isSending: false, error: '' });
const emptyStore = { getSnapshot: () => emptySnapshot, subscribe: () => () => {}, setText: () => {}, clearIfUnchanged: () => {}, flush: () => true };
const SYNC_IDLE_MS = 1000;
const SYNC_PULL_GAP_MS = 2000;
const SYNC_INTENT_WAIT_MS = 2000;
const sameAttachments = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
const exceedsMaxRecordBytes = (value) => value.length > MAX_RECORD_BYTES || (value.length * 3 > MAX_RECORD_BYTES && textEncoder.encode(value).length > MAX_RECORD_BYTES);

function createStore(sessionId, home, signal, storage, syncRequested) {
  const key = `composerDraft:v1:${encodeURIComponent(home)}:${sessionId}`;
  const fresh = () => ({ version: 1, home, sessionId, text: '', revision: createUuid(), pending: null });
  let record = fresh(), snapshot = emptySnapshot, savedRaw, error = '', corrupt = false, dirtyText = false, lease = null;
  let persistTimer = null, pendingPersist = null, lastPersistAt = -Infinity;
  const listeners = new Set();
  let imageStore = null, imageUnsubscribe = null, imageContext = null, imageLatched = false;
  function clearPersistTimer() {
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  }
  function flushPersist() {
    clearPersistTimer();
    if (!pendingPersist) return true;
    const next = pendingPersist;
    pendingPersist = null;
    return save(next, false, dirtyText ? next : null, false);
  }
  function publish() {
    const image = imageStore?.getSnapshot();
    const source = image || record;
    snapshot = { text: source.text, revision: source.revision, pending: source.pending, isSending: Boolean(lease),
      error: image?.error?.message || error, ...(imageLatched || corrupt ? { imageRecovery: true } : {}),
      ...(remote ? { remoteDraft: { text: remote.text, attachments: remote.attachments.length } } : {}) };
    listeners.forEach(listener => listener());
  }
  function read(raw) {
    if (raw == null) return fresh();
    if (exceedsMaxRecordBytes(raw)) throw new Error('Saved draft is too large.');
    const value = JSON.parse(raw);
    if (!value || value.version !== 1 || value.home !== home || value.sessionId !== sessionId || typeof value.text !== 'string' || !UUID.test(value.revision)
      || (value.pending != null && (!UUID.test(value.pending.requestId) || typeof value.pending.text !== 'string' || !UUID.test(value.pending.draftRevision)))) throw new Error('Invalid saved draft.');
    const pending = value.pending ? Object.freeze({ requestId: value.pending.requestId, text: value.pending.text, draftRevision: value.pending.draftRevision,
      ...(Object.prototype.hasOwnProperty.call(value.pending, 'attachments') ? { attachments: cloneImageAttachments(value.pending.attachments) } : {}) }) : null;
    return { version: 1, home, sessionId, text: value.text, revision: value.revision, pending };
  }
  function refresh() {
    if (signal.aborted || imageLatched) return;
    try {
      const raw = storage.getItem(key);
      if (raw === savedRaw && !corrupt) return;
      const restored = read(raw);
      record = dirtyText ? { ...restored, text: record.text, revision: record.revision } : restored;
      savedRaw = raw; corrupt = false; error = ''; publish();
    } catch { corrupt = true; error = 'Saved draft could not be read. Its request identity was kept. Start another conversation or restore device storage before sending.'; publish(); }
  }
  function save(next, required = false, localDraft = dirtyText ? next : null, shouldSchedulePush = true) {
    clearPersistTimer(); pendingPersist = null;
    if (signal.aborted) return false;
    try {
      if (corrupt) throw new Error('Saved draft is unreadable');
      // Fail closed when this writer has observed a different saved value. This
      // synchronous readback is not an atomic cross-window transaction.
      const currentRaw = storage.getItem(key);
      if (currentRaw !== savedRaw) {
        const restored = read(currentRaw);
        record = localDraft ? { ...restored, text: localDraft.text, revision: localDraft.revision } : restored;
        savedRaw = currentRaw; dirtyText = Boolean(localDraft); error = CHANGED_ERROR; publish(); return false;
      }
      const encoded = JSON.stringify(next);
      if (exceedsMaxRecordBytes(encoded)) throw new Error('Draft record is too large');
      storage.setItem(key, encoded); savedRaw = encoded; lastPersistAt = Date.now(); record = next; dirtyText = false; error = '';
      if (remote && remote.text === next.text) remote = null;
      publish(); if (shouldSchedulePush) schedulePush(); return true;
    } catch {
      if (!required) record = next;
      if (!corrupt) error = SAVE_ERROR;
      publish(); return false;
    }
  }
  // Server copy of this draft (see composerDraftSync.js). `base` is the server draft this
  // device last saw or wrote; local text that differs from it is this device's own typing.
  const syncKey = `composerDraftSync:v1:${encodeURIComponent(home)}:${sessionId}`;
  let syncMode = syncRequested ? 'on' : 'off', base = readBase(), remote = null;
  let pushTimer = null, pushing = null, pushAgain = false, pulling = false, lastPull = 0, attachments = null;
  function readBase() {
    const empty = { revision: 0, text: '', pendingId: null, attachments: [] };
    if (!syncRequested) return empty;
    try {
      const value = JSON.parse(storage.getItem(syncKey) || 'null');
      return value && Number.isSafeInteger(value.revision) && typeof value.text === 'string' ? { ...empty, ...value } : empty;
    } catch { return empty; }
  }
  function setBase(draft) {
    base = { revision: draft.revision, text: draft.text, pendingId: draft.pending?.requestId || null, attachments: draft.attachments || [] };
    try { storage.setItem(syncKey, JSON.stringify(base)); } catch { /* The server copy still converges on the next change. */ }
  }
  const syncable = () => syncMode === 'on' && !signal.aborted && !imageLatched && !corrupt && !record.pending?.attachments;
  const localAttachments = () => attachments?.get() ?? base.attachments;
  const localTyped = () => record.text !== base.text && record.text.trim() !== '';
  const unsyncedPending = () => Boolean(record.pending) && record.pending.requestId !== base.pendingId;
  const matchesBase = () => record.text === base.text && (record.pending?.requestId || null) === base.pendingId && sameAttachments(localAttachments(), base.attachments);
  function serverPending(pending) {
    return pending ? Object.freeze({ requestId: pending.requestId, text: pending.text,
      draftRevision: UUID.test(pending.draftRevision || '') ? pending.draftRevision : record.revision }) : null;
  }
  // Rules for a server draft that is not the one this device last saw.
  function reconcile(draft) {
    if (draft.text === record.text && (draft.pending?.requestId || null) === (record.pending?.requestId || null)) {
      setBase(draft); remote = null; publish(); return false;
    }
    if (unsyncedPending() && draft.pending && draft.pending.text === record.pending.text) {
      // The same message was prepared on another device: share its request id so a retry dedupes.
      const pending = Object.freeze({ ...record.pending, requestId: draft.pending.requestId });
      const local = dirtyText ? record : null;
      if (!save({ ...record, pending }, true, local)) return false;
      setBase(draft);
      return record.text !== draft.text;
    }
    const keepPending = unsyncedPending();
    if (!localTyped() && !lease) {
      const next = { ...record, text: draft.text, revision: draft.text === record.text ? record.revision : createUuid(),
        pending: keepPending ? record.pending : serverPending(draft.pending) };
      if (!save(next, true)) return false;
      if (draft.attachments.length && !localAttachments().length) attachments?.adopt(draft.attachments);
      setBase(draft); remote = null; publish();
      return keepPending;
    }
    remote = draft.text.trim() && draft.text !== record.text ? draft : null;
    setBase(draft); publish();
    return true;
  }
  function schedulePush() {
    if (!syncable()) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { pushTimer = null; void push(); }, SYNC_IDLE_MS);
  }
  function push() {
    clearTimeout(pushTimer); pushTimer = null;
    if (!syncable()) return Promise.resolve('off');
    if (pushing) { pushAgain = true; return pushing; }
    if (matchesBase()) return Promise.resolve('ok');
    const sent = { text: record.text, attachments: localAttachments(),
      pending: record.pending ? { requestId: record.pending.requestId, text: record.pending.text, draftRevision: record.pending.draftRevision } : null };
    pushing = putServerDraft(sessionId, { ...sent, expectedRevision: base.revision }, signal).then(result => {
      if (signal.aborted) return 'off';
      if (result.status === 'ok') setBase(result.draft);
      else if (result.status === 'conflict') pushAgain = reconcile(result.draft) || pushAgain;
      else if (result.status === 'local-only') syncMode = 'local-only';
      return result.status;
    }).finally(() => {
      pushing = null;
      if (pushAgain && syncable()) { pushAgain = false; void push(); } else pushAgain = false;
    });
    return pushing;
  }
  async function pull(force = false) {
    if (!syncable() || pulling || (!force && Date.now() - lastPull < SYNC_PULL_GAP_MS)) return;
    pulling = true; lastPull = Date.now();
    try {
      const result = await fetchServerDraft(sessionId, signal);
      if (signal.aborted) return;
      if (result.status === 'local-only') { syncMode = 'local-only'; clearTimeout(pushTimer); pushTimer = null; return; }
      if (result.status !== 'ok') return;
      if (result.draft.revision !== base.revision) { if (reconcile(result.draft)) schedulePush(); }
      else if (!matchesBase()) schedulePush();
    } finally { pulling = false; }
  }
  async function publishIntent(intent, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (syncable() && record.pending && base.pendingId !== record.pending.requestId && Date.now() < deadline) {
      let timer;
      const status = await Promise.race([pushing || push(), new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now())); })]);
      clearTimeout(timer);
      if (!['ok', 'conflict'].includes(status)) break;
    }
    const pending = record.pending;
    if (pending && pending.requestId !== intent.requestId && pending.text === intent.text) return { ...intent, ...pending, reused: true };
    return intent;
  }
  const unwatch = syncRequested ? watchComposerDraftVisibility({
    onVisible: () => { if (listeners.size) void pull(); },
    onHidden: () => { flushPersist(); if (pushTimer) void push(); },
  }) : () => {};
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') flushPersist();
  };
  const onPageHide = () => { flushPersist(); };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange);
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);
  signal.addEventListener?.('abort', () => {
    clearPersistTimer(); pendingPersist = null;
    clearTimeout(pushTimer); pushTimer = null;
    unwatch();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange);
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
  }, { once: true });

  const store = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      const opening = listeners.size === 0;
      listeners.add(listener);
      if (opening) void pull();
      return () => listeners.delete(listener);
    },
    refresh,
    flush: flushPersist,
    pullServer: force => pull(force),
    // Waits (bounded) for a prepared send's request id to reach the server, so a retry from
    // another device reuses it. Returns the intent to send, which may be the other device's.
    // Synchronous (no extra tick before the send) when nothing needs publishing.
    syncIntent(intent, timeoutMs = SYNC_INTENT_WAIT_MS) {
      if (!intent?.requestId || !syncable() || !record.pending || base.pendingId === record.pending.requestId) return intent;
      return publishIntent(intent, timeoutMs);
    },
    useRemoteDraft() {
      if (!remote || signal.aborted || imageLatched || lease) return false;
      const draft = remote;
      remote = null;
      dirtyText = true;
      const saved = save({ ...record, text: draft.text, revision: createUuid(), pending: unsyncedPending() ? record.pending : record.pending || serverPending(draft.pending) });
      if (saved && draft.attachments.length && !localAttachments().length) attachments?.adopt(draft.attachments);
      publish();
      return saved;
    },
    dismissRemoteDraft() { if (remote) { remote = null; publish(); } },
    // The file attachment store reports its {name, path} list here so it syncs with the text.
    bindAttachments(binding) {
      attachments = binding;
      const unsubscribe = binding.subscribe?.(() => schedulePush());
      return () => { if (attachments === binding) attachments = null; unsubscribe?.(); };
    },
    // A getter never creates a DB or authorizes transport from legacy metadata.
    getImageStore: () => imageStore,
    observeImages(context) {
      if (signal.aborted || context.signal?.aborted || !context.isCurrent()) throw new Error('The image draft scope changed.');
      if (imageStore && imageContext === context && imageStore.getSnapshot().storageState !== 'closed') return imageStore;
      if (imageStore && imageStore.getSnapshot().storageState !== 'closed' && imageContext?.isCurrent()) return imageStore;
      const retainedDraft = imageStore?.getSnapshot();
      imageUnsubscribe?.(); imageStore?.close();
      clearPersistTimer(); pendingPersist = null;
      imageLatched = true; imageContext = context;
      imageStore = createUserImageDraftStore({ scope: context.scope, signal: context.signal,
        isCurrent: () => !signal.aborted && !context.signal?.aborted && context.isCurrent(),
        legacy: { readRaw: () => storage.getItem(key), writeMarker(marker) { storage.setItem(key, marker); savedRaw = marker; } },
        ...(retainedDraft ? { initialDraft: { text: retainedDraft.text, revision: retainedDraft.revision } }
          : !corrupt || dirtyText ? { initialDraft: { text: record.text, revision: record.revision } } : {}) });
      imageUnsubscribe = imageStore.subscribe(() => { error = ''; publish(); });
      publish(); return imageStore;
    },
    setText(value) {
      if (signal.aborted) return;
      const currentText = imageStore ? imageStore.getSnapshot().text : record.text;
      const text = typeof value === 'function' ? value(currentText) : value;
      if (typeof text !== 'string' || text === currentText) return;
      if (imageLatched) {
        try { if (!imageStore || imageContext?.isCurrent() !== true) return; imageStore.setText(text); }
        catch (failure) { error = failure.message || SAVE_ERROR; publish(); }
        return;
      }
      dirtyText = true;
      const next = { ...record, text, revision: createUuid() };
      const now = Date.now();
      if (!persistTimer && (savedRaw == null || now - lastPersistAt >= STORAGE_PERSIST_DEBOUNCE_MS)) {
        save(next);
        return;
      }
      if (corrupt) {
        record = next;
        publish();
        return;
      }
      const encoded = JSON.stringify(next);
      if (exceedsMaxRecordBytes(encoded)) {
        clearPersistTimer();
        pendingPersist = null;
        record = next;
        error = SAVE_ERROR;
        publish();
        return;
      }
      record = next;
      error = '';
      if (remote && remote.text === next.text) remote = null;
      pendingPersist = next;
      publish();
      schedulePush();
      clearPersistTimer();
      persistTimer = setTimeout(() => {
        persistTimer = null;
        flushPersist();
      }, STORAGE_PERSIST_DEBOUNCE_MS);
    },
    ensureSavedForPaste(text, revision) {
      if (signal.aborted || imageLatched || corrupt || record.pending || record.text !== text || record.revision !== revision) return false;
      return save({ ...record }, true, record);
    },
    finalizeLargePaste({ baseText, baseRevision, localText, localRevision, remaining }) {
      if (signal.aborted || imageLatched || corrupt || record.pending || record.text !== localText || record.revision !== localRevision || typeof remaining !== 'string') return false;
      try {
        const raw = storage.getItem(key);
        if (raw === null || raw !== savedRaw) return false;
        const base = read(raw);
        if (base.pending || base.text !== baseText || base.revision !== baseRevision) return false;
        return save({ ...record, text: remaining, revision: createUuid() }, true, record);
      } catch { return false; }
    },
    finalizeSavedPaste({ baseText, baseRevision, remaining }) {
      return store.finalizeLargePaste({ baseText, baseRevision, localText: baseText, localRevision: baseRevision, remaining });
    },
    clearIfUnchanged(revision, submittedText) {
      if (imageLatched) {
        const current = imageStore?.getSnapshot();
        if (current && !current.pending && current.localIds.length === 0 && current.revision === revision
          && current.text.trim() === submittedText.trim()) store.setText('');
        return;
      }
      if (record.text && record.revision === revision && record.text.trim() === submittedText.trim()) {
        // An obsolete automatic clear must not become an empty local edit over
        // another writer's newer draft. Keep any already-unsaved local text.
        const localDraft = dirtyText ? record : null;
        dirtyText = true;
        save({ ...record, text: '', revision: createUuid() }, false, localDraft);
      }
    },
    // Promoted scopes await native Blob/text/intent commitment. Legacy-only
    // scopes retain the synchronous text codec; metadata alone grants no send authority.
    prepareIntent(text, attachments, source, requestId) {
      if (imageLatched) {
        if (!imageStore || imageContext?.isCurrent() !== true) throw new Error('The saved image draft is unavailable.');
        const native = imageStore, current = native.getSnapshot();
        const captured = source || { draftRevision: current.revision, localIds: [...current.localIds] };
        const input = { text, ...(attachments === undefined ? {} : { attachments: cloneImageAttachments(attachments) }),
          draftRevision: captured.draftRevision, localIds: [...captured.localIds], ...(requestId === undefined ? {} : { requestId }) };
        return native.flush().then(() => native.prepareIntent(input));
      }
      if (requestId !== undefined) throw new Error('The saved image draft is unavailable.');
      if (corrupt) refresh();
      const images = attachments === undefined ? null : cloneImageAttachments(attachments);
      const pendingImages = record.pending && Object.prototype.hasOwnProperty.call(record.pending, 'attachments');
      const same = images || pendingImages
        ? Boolean(images && pendingImages && sameImageInput({ text, attachments: images }, { text: record.pending.text, attachments: record.pending.attachments }))
        : record.pending?.text === text;
      if (record.pending && (images || pendingImages) && !same) throw new Error('An unresolved image or message request is pending. Confirm its outcome before changing the image manifest.');
      const existing = same ? record.pending : null;
      const pending = existing || Object.freeze({ requestId: createUuid(), text, draftRevision: record.revision, ...(images ? { attachments: images } : {}) });
      if (!save({ ...record, pending }, true)) throw new Error(error || SAVE_ERROR);
      return { ...pending, reused: Boolean(existing) };
    },
    confirmIntent(requestId, receipt) {
      if (imageLatched) {
        if (!imageStore || imageContext?.isCurrent() !== true) throw new Error('The saved image draft is unavailable.');
        return imageStore.confirmIntent({ requestId, receipt });
      }
      if (record.pending?.requestId === requestId) return save({ ...record, pending: null });
    },
    claimSend() { if (signal.aborted || lease) return null; lease = {}; publish(); return lease; },
    releaseSend(expected) { if (lease === expected) { lease = null; publish(); } },
  };
  refresh(); if (snapshot === emptySnapshot) publish();
  if (syncRequested) void pull();
  return store;
}

export function createComposerDraftStore(sessionId, { home, signal, storage, sync = false }) {
  return createStore(sessionId, home, signal, storage, sync);
}

export function getComposerDraftStore(sessionId) {
  if (!sessionId) return emptyStore;
  const signal = getEnvironmentSignal();
  let scope = stores.get(signal); if (!scope) { scope = new Map(); stores.set(signal, scope); }
  const home = new URL(resolveHomeApiUrl('/'), window.location.origin).href.replace(/\/$/, '');
  const key = `${home}:${sessionId}`;
  let store = scope.get(key);
  if (!store) {
    // Server drafts are kept by the home server for its own signed-in user's threads only.
    const sync = isComposerDraftSyncEnabled() && isStructuredSessionId(sessionId) && !getActiveEnvironment() && Boolean(getEnvironmentCacheScope().identity);
    store = createStore(sessionId, home, signal, getEnvironmentStorage(), sync); scope.set(key, store);
  }
  else store.refresh();
  return store;
}
