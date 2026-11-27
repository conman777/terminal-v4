import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { hasWorkspaceToolsHost, openWorkspaceToolsPanel } from '../utils/workspaceToolsPanel';
import { openDiffPane } from '../utils/diffPane';
import { ErrorBoundary } from './ErrorBoundary';
import { LazyDiffPane } from './LazyDiffPane';
import { WorkspacePanel } from './WorkspacePanel';
import './TurnChangesCard.css';

const PREVIEW_FILES = 4;

function Delta({ added, removed }) {
  return <span className="turn-changes-delta"><span className="turn-changes-added">+{(added ?? 0).toLocaleString()}</span><span className="turn-changes-removed">−{(removed ?? 0).toLocaleString()}</span></span>;
}

// T3 Code's per-turn summary: how much the agent changed, the first few files, and Open diff,
// which shows the full diff beside the chat (or full screen on phones).
export function TurnChangesCard({ changes, workspacePath, onComment }) {
  const [sheet, setSheet] = useState(null);
  const count = changes.files.length;
  const canOpenInspector = Boolean(workspacePath) && hasWorkspaceToolsHost();
  const turnRange = { from: changes.from, to: changes.to };

  useEffect(() => { setSheet(null); }, [workspacePath, changes.from, changes.to]);

  const open = (initialFile = '') => {
    if (!openDiffPane({ workspacePath, turnRange, initialFile, onComment })) setSheet({ initialFile });
  };

  return (
    <section className="turn-changes" aria-label="Files changed in this turn">
      <div className="turn-changes-head">
        <span className="turn-changes-title"><span>{count === 1 ? '1 changed file' : `${count} changed files`}</span><Delta added={changes.added} removed={changes.removed} /></span>
        {workspacePath && (
          <div className="turn-changes-actions">
            {canOpenInspector && (
              <button type="button" className="turn-changes-toggle turn-changes-inspector"
                onClick={() => openWorkspaceToolsPanel({ initialTool: 'git', workspacePath, turnRange })}>
                Open in Inspector
              </button>
            )}
            <button type="button" className="turn-changes-toggle turn-changes-open" aria-haspopup="dialog" onClick={() => open()}>Open diff</button>
          </div>
        )}
      </div>
      {count > 0 && <ul className="turn-changes-files" aria-label="Changed files">
        {changes.files.slice(0, PREVIEW_FILES).map(file => <li key={file.path}>
          <button type="button" className="turn-changes-file" aria-label={file.path} disabled={!workspacePath} onClick={() => open(file.path)}>
            <span className="turn-changes-path">{file.path}</span>{file.binary ? <span className="turn-changes-delta">binary</span> : <Delta added={file.added} removed={file.removed} />}
          </button>
        </li>)}
        {count > PREVIEW_FILES && <li className="turn-changes-more">{count - PREVIEW_FILES === 1 ? '1 more file' : `${(count - PREVIEW_FILES).toLocaleString()} more files`}</li>}
      </ul>}
      {sheet && createPortal(
        <WorkspacePanel kind="tools" forceSheet expanded label="Diff" onClose={() => setSheet(null)}>
          <ErrorBoundary name="diff"><LazyDiffPane workspacePath={workspacePath} turnRange={turnRange} initialFile={sheet.initialFile} onComment={onComment} onClose={() => setSheet(null)} /></ErrorBoundary>
        </WorkspacePanel>,
        document.body,
      )}
    </section>
  );
}
