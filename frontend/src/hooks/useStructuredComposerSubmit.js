import { useCallback, useEffect, useRef } from 'react';
import { withAttachedFiles } from '../utils/attachedFiles';
import { environmentAllows } from '../utils/runtimePermissions';
import { getActiveEnvironment } from '../utils/remoteEnvironments';
import { newNativeFollowup } from '../utils/nativeFollowupQueue';
import { MIGRATABLE_FOLLOWUPS, enqueueServerFollowup, migrateLocalFollowups } from '../utils/serverFollowupQueue';
import { withOrchestraInstructions } from '../utils/orchestraMode';
import { PLAN_MARKER } from '../utils/planMode';

export const COMPOSER_NOTICES = {
  checkingQueue: 'Checking the follow-up queue. Your draft was kept; try again in a moment.',
  serverQueued: 'Queued on the server.',
  serverQueuedHeld: 'Queued on the server. The queue is paused: open Queue to resume it.',
  notAccepted: 'Message was not accepted. Your draft was kept.',
  terminalConnecting: 'Terminal is still connecting. Command queued.',
  selectionChanged: 'The conversation or file selection changed while preparing. Your draft was kept; try again.',
  queueFailed: 'Could not queue this message. Your draft was kept.',
  sendFailed: 'Send failed. Your draft was kept.',
};

export function buildComposerPayload({ text, attachmentPaths, isV4Session, hasUserImages, isStructuredSession, planMode, isClaudeOrCodex, orchestra }) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  const basePayload = isV4Session && hasUserImages ? withAttachedFiles(typeof text === 'string' ? text : '', attachmentPaths)
    : isStructuredSession ? `${planMode && isClaudeOrCodex && (trimmed || attachmentPaths.length) ? PLAN_MARKER : ''}${withAttachedFiles(trimmed, attachmentPaths)}`
      : [attachmentPaths.join(' '), trimmed].filter(Boolean).join(' ').trim();
  const payload = orchestra?.active && basePayload.trim()
    ? withOrchestraInstructions(basePayload.trim(), { step: orchestra.step?.label, team: orchestra.team || undefined })
    : basePayload;
  return { trimmed, payload };
}

/**
 * Follow-up submission shared by the desktop pane and the mobile shell: builds the payload,
 * routes it to the server queue, the native follow-up queue or a direct send, and drains the
 * native queue once the agent is idle. Platform differences are injected:
 * - `isSessionCurrent(sessionId)`: extra liveness check (mounted, visible, same session).
 * - `notify(message, { persistent })`: shows a notice ('' clears it).
 * - `clearNoticeOnLocalQueue`: clear the notice after saving to the native queue.
 */
export function useStructuredComposerSubmit(options) {
  const latest = useRef(options);
  latest.current = options;
  const { sessionId, serverQueue, queueError, queuedMessages, nativeQueue, planMode, userImages, session, structured, sessionInputAllowed, orchestra } = options;

  const composerRouteRef = useRef('');
  composerRouteRef.current = JSON.stringify([sessionId, Boolean(structured.isStreaming), serverQueue.status,
    serverQueue.snapshot?.revision ?? null, serverQueue.snapshot?.order?.length ?? 0, queueError,
    queuedMessages.map(item => [item.id, item.status]), Boolean(userImages),
    userImages?.items?.map(item => [item.localId, item.status]) ?? [], planMode, orchestra.active, orchestra.step?.key ?? null,
    session?.model, session?.reasoning, session?.serviceTier,
    sessionInputAllowed, structured.historyOnly, structured.requiresCleanup, structured.connectionState,
    structured.isSending, structured.isInterrupting]);

  const sendImageDraftRef = useRef(options.sendImageDraft);
  sendImageDraftRef.current = options.sendImageDraft;
  const structuredSendMessageRef = useRef(structured.sendMessage);
  structuredSendMessageRef.current = structured.sendMessage;

  const handleComposerSubmit = useCallback(async (text) => {
    const o = latest.current;
    const { sessionId: id, isStructuredSession, isV4Session, isClaudeChat, isCodexSession, userImages: images, structured: agent, orchestra: team } = o;
    const isClaudeOrCodex = isClaudeChat || isCodexSession;
    const { attachments, requestRef, notify } = o;
    if (attachments.draftError || !attachments.validate()) return;
    if (!id || requestRef.current || !environmentAllows(getActiveEnvironment(), isStructuredSession ? 'agentExecute' : 'terminalInput')) return;
    if (isClaudeOrCodex && o.queueError && !o.queueError.startsWith('The follow-up queue could not be saved')) return;
    if (o.queuedMessages.some(item => item.status === 'editing')) return;
    const submittedAttachments = attachments.items;
    const submittedDraftRevision = o.draft.revision;
    const attachmentPaths = submittedAttachments.map(attachment => attachment?.path).filter(path => typeof path === 'string' && path.trim());
    const { trimmed, payload } = buildComposerPayload({ text, attachmentPaths, isV4Session, hasUserImages: Boolean(images), isStructuredSession, planMode: o.planMode, isClaudeOrCodex, orchestra: team });
    if (!payload.trim() && !(isV4Session && images?.items.length)) return;
    const usesServerQueue = isClaudeOrCodex || (isV4Session && !images?.items.length);
    if (usesServerQueue && o.serverQueue.status === 'unknown' && agent.isStreaming) {
      notify(COMPOSER_NOTICES.checkingQueue, { persistent: true });
      return;
    }
    const request = {};
    requestRef.current = request;
    o.setSubmitting(true);
    const route = composerRouteRef.current;
    // V4's own agent accepts a direct message beside a paused queue, so only a running one takes the next turn.
    const waiting = o.serverQueue.snapshot?.order.length && !(isV4Session && o.serverQueue.snapshot.mode === 'held');
    const queueing = usesServerQueue && o.serverQueue.status === 'available' && (agent.isStreaming || waiting);
    const dropSubmittedAttachments = () => attachments.setItems(current => current.filter(attachment => !submittedAttachments.includes(attachment)));
    try {
      const admission = await attachments.dispatch(submittedAttachments,
        () => o.isSessionCurrent(id) && composerRouteRef.current === route && requestRef.current === request
          && environmentAllows(getActiveEnvironment(), isStructuredSession ? 'agentExecute' : 'terminalInput'),
        async () => {
          if (queueing) {
            const queued = await (isV4Session ? enqueueServerFollowup(id, payload, { resumeEmpty: true }) : enqueueServerFollowup(id, payload));
            if (requestRef.current !== request) return;
            o.draft.clear(submittedDraftRevision, trimmed);
            dropSubmittedAttachments();
            o.serverQueue.refresh();
            notify(queued.mode === 'held' ? COMPOSER_NOTICES.serverQueuedHeld : COMPOSER_NOTICES.serverQueued, { persistent: false });
            return;
          }
          if (isClaudeOrCodex && (agent.isStreaming || o.queuedMessages.length)) {
            if (o.draft.error && o.queuedMessages.some(item => item.text === payload)) return;
            const item = newNativeFollowup(payload);
            if (!o.nativeQueue.update(current => [...current, item])) return;
            if (!o.draft.error) o.draft.clear(submittedDraftRevision, trimmed);
            dropSubmittedAttachments();
            if (o.clearNoticeOnLocalQueue) notify('', { persistent: false });
            return;
          }
          const result = isV4Session && images ? await sendImageDraftRef.current(payload)
            : isStructuredSession ? await structuredSendMessageRef.current(payload) : o.handleChatSend(payload);
          if (result?.completion) await result.completion;
          if (requestRef.current !== request) return;
          if (isStructuredSession && result?.accepted !== true) {
            notify(COMPOSER_NOTICES.notAccepted, { persistent: true });
            return;
          }
          if (!result?.draftManaged) {
            o.draft.clear(submittedDraftRevision, trimmed);
            dropSubmittedAttachments();
          }
          if (team.active) o.clearOrchestraStep();
          notify(result?.queued ? COMPOSER_NOTICES.terminalConnecting : '', { persistent: false });
        });
      if (admission.started) await admission.completion;
      else if (requestRef.current === request) notify(COMPOSER_NOTICES.selectionChanged, { persistent: true });
    } catch (error) {
      if (requestRef.current === request) notify(error.message || (queueing ? COMPOSER_NOTICES.queueFailed : COMPOSER_NOTICES.sendFailed), { persistent: true });
    } finally {
      if (requestRef.current === request) { requestRef.current = null; o.setSubmitting(false); }
    }
  }, []);

  const isClaudeOrCodexSession = options.isClaudeChat || options.isCodexSession;
  // Once the host owns the queue, unsent items saved in this tab move there (once) so every
  // device sees them and the server sends them when the turn ends.
  const migratingRef = useRef(false);
  useEffect(() => {
    if (!isClaudeOrCodexSession || serverQueue.status !== 'available' || migratingRef.current || !sessionId) return;
    const movable = queuedMessages.filter(item => MIGRATABLE_FOLLOWUPS.has(item.status));
    if (!movable.length || !sessionInputAllowed || !environmentAllows(getActiveEnvironment(), 'agentExecute')) return;
    migratingRef.current = true;
    (async () => {
      try {
        const moved = new Set(await migrateLocalFollowups(sessionId, movable));
        if (moved.size) {
          nativeQueue.update(current => current.filter(item => !moved.has(item.id)));
          serverQueue.refresh();
        }
      } catch { /* Items stay in this tab; a later attempt checks their receipts first. */ }
      finally { migratingRef.current = false; }
    })();
  }, [isClaudeOrCodexSession, nativeQueue, queuedMessages, serverQueue, sessionId, sessionInputAllowed]);

  useEffect(() => {
    const head = queuedMessages[0];
    if (!head || serverQueue.status === 'available') return;
    if (structured.isStreaming && head.status === 'waiting') {
      nativeQueue.update(current => current.map(item => item.id === head.id ? { ...item, status: 'queued' } : item));
      return;
    }
    if (!isClaudeOrCodexSession || !sessionInputAllowed || structured.historyOnly || structured.requiresCleanup || structured.connectionState !== 'online') return;
    if (structured.isStreaming || head.status !== 'queued') return;
    if (!nativeQueue.update(current => current[0]?.id === head.id && current[0].status === 'queued'
      ? current.map(item => item.id === head.id ? { ...item, status: 'sending' } : item) : current)) return;
    (async () => {
      let accepted = false;
      try { accepted = (await structuredSendMessageRef.current(head.text))?.accepted === true; } catch { /* Keep an unconfirmed send for review. */ }
      const saved = nativeQueue.update(current => {
        const index = current.findIndex(item => item.id === head.id && item.status === 'sending');
        if (index < 0) return current;
        const updated = [...current];
        if (accepted) {
          updated.splice(index, 1);
          if (index === 0 && updated[0]?.status === 'queued') updated[0] = { ...updated[0], status: 'waiting' };
        } else updated[index] = { ...updated[index], status: 'held' };
        return updated;
      });
      if (!saved) nativeQueue.holdLocal(head.id);
    })();
  }, [isClaudeOrCodexSession, nativeQueue, queuedMessages, serverQueue.status, sessionInputAllowed, structured.connectionState, structured.historyOnly, structured.isStreaming, structured.requiresCleanup]);

  return { handleComposerSubmit };
}
