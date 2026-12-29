import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WorkspaceGitPanel } from './WorkspaceGitPanel';
import { setUser } from '../utils/auth';
const apiFetch = vi.fn();
const apiGet = vi.fn(), apiPost = vi.fn();
vi.mock('../utils/api', () => ({ apiFetch: (...args) => apiFetch(...args), apiGet: (...args) => apiGet(...args), apiPost: (...args) => apiPost(...args) }));
const path = '/projects/example';
const tree = { id: 'tree', name: 'Fix example', path: '/tasks/example', branch: 'codex/fix-example', available: true };
const reply = data => ({ ok: true, json: async () => data });
describe('WorkspaceGitPanel', () => {
  beforeEach(() => {
    localStorage.clear(); setUser({ id: 'fixture-user' });
    apiFetch.mockReset(); apiFetch.mockImplementation(async url => {
      if (url.includes('/worktrees') || url.includes('/checkpoints')) return reply([]);
      if (url.includes('/diff')) return reply({ patch: '+<script>unsafe()</script>', binary: false, truncated: false });
      return reply({ branch: 'feature', files: [{path: 'src/example.js', status:' M', added:2, removed:1}], truncated:false });
    });
  });
  it('reviews escaped diff text and staged changes', async () => {
    render(<WorkspaceGitPanel workspacePath={path} />);
    fireEvent.click(await screen.findByRole('button',{name:/src\/example.js/}));
    expect(await screen.findByText((_, node) => node?.classList?.contains('diff-text') && node.textContent === '<script>unsafe()</script>')).toHaveClass('diff-added');
    expect(document.querySelector('script')).toBeNull();
    fireEvent.change(screen.getByLabelText('Review changes'),{target:{value:'staged'}});
    await waitFor(()=>expect(apiFetch.mock.calls.some(([url])=>url.includes('mode=staged'))).toBe(true));
  });
  it('commits the changed files from the Git section and reads the changes again', async () => {
    apiGet.mockResolvedValue({ files: [{ path: 'src/example.js', status: 'M', added: 2, removed: 1 }] });
    apiPost.mockResolvedValue({ branch: 'feature', pushed: false });
    render(<WorkspaceGitPanel workspacePath={path} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Commit, push & PR' }));
    fireEvent.change(await screen.findByLabelText('Commit message'), { target: { value: 'fix: example' } });
    const reads = () => apiFetch.mock.calls.filter(([url]) => url.includes('/status')).length;
    const before = reads();
    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    expect(await screen.findByText('Committed to feature')).toBeVisible();
    expect(apiPost.mock.calls).toEqual([['/api/workspace/git/commit', { path, message: 'fix: example', push: false }]]);
    await waitFor(() => expect(reads()).toBe(before + 2));
  });
  it('creates and starts an isolated task in the returned directory', async () => {
    const onStartTask=vi.fn(); apiFetch.mockImplementation(async (url,options)=>options?.method==='POST'?reply(tree):reply(url.includes('/status')?{branch:'main',files:[]}:[]));
    render(<WorkspaceGitPanel workspacePath={path} onStartTask={onStartTask} />);
    await screen.findByText('No changed files in this view.');
    fireEvent.change(screen.getByLabelText('Task name'),{target:{value:'Fix example'}});
    fireEvent.click(screen.getByRole('button',{name:'Create isolated task'}));
    fireEvent.click(await screen.findByRole('button',{name:'Start Fix example'}));
    expect(onStartTask).toHaveBeenCalledWith(tree.path);
    expect(apiFetch.mock.calls.find(([,options])=>options?.method==='POST')).toEqual(['/api/workspace/git/worktrees',{method:'POST',signal:expect.any(AbortSignal),body:{path,name:'Fix example',baseRef:'HEAD',operationId:expect.any(String)}}]);
  });
  it('retains the same operation after an ambiguous creation error', async () => {
    const requests = [];
    apiFetch.mockImplementation(async (url, options) => {
      if (options?.method === 'POST') { requests.push(options.body); if (requests.length === 1) throw new Error('Connection lost'); return reply(tree); }
      return reply(url.includes('/status') ? { branch: 'main', files: [] } : []);
    });
    render(<WorkspaceGitPanel workspacePath={path} />);
    await screen.findByText('No changed files in this view.');
    fireEvent.change(screen.getByLabelText('Task name'), { target: { value: 'Fix example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create isolated task' }));
    await screen.findByText('Connection lost');
    fireEvent.click(screen.getByRole('button', { name: 'Create isolated task' }));
    await screen.findByRole('button', { name: 'Start Fix example' });
    expect(requests.map(request => request.operationId)).toEqual([expect.any(String), requests[0].operationId]);
  });

  it('shows unconfirmed checkouts without allowing them to start or archive', async () => {
    apiFetch.mockImplementation(async url => reply(url.includes('/worktrees') ? [{ ...tree, available: false, creationStatus: 'unconfirmed' }] : url.includes('/status') ? { branch: 'main', files: [] } : []));
    render(<WorkspaceGitPanel workspacePath={path} onStartTask={vi.fn()} />);
    expect(await screen.findByText('Creation unconfirmed · inspect the checkout before retrying')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Start Fix example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Archive Fix example' })).toBeDisabled();
  });

  it('offers to remove an unfinished checkout and refreshes the list afterwards', async () => {
    let discarded = false;
    apiFetch.mockImplementation(async (url, options) => {
      if (url === '/api/workspace/git/worktrees/discard') { discarded = true; return reply({ discarded: true }); }
      if (url.includes('/worktrees?')) return reply(discarded ? [] : [{ ...tree, available: false, creationStatus: 'unconfirmed' }]);
      return reply(url.includes('/status') ? { branch: 'main', files: [] } : []);
    });
    render(<WorkspaceGitPanel workspacePath={path} onStartTask={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove unfinished Fix example' }));
    expect(await screen.findByText('Unfinished checkout removed.')).toBeVisible();
    expect(apiFetch).toHaveBeenCalledWith('/api/workspace/git/worktrees/discard', { method: 'POST', body: { path, worktreeId: 'tree' } });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove unfinished Fix example' })).toBeNull());
  });

  it('shows binary and truncation limitations', async () => {
    apiFetch.mockImplementation(async url=>url.includes('/worktrees')||url.includes('/checkpoints')?reply([]):url.includes('/diff')?reply({patch:'',binary:true,truncated:true}):reply({branch:'main',files:[{path:'binary.bin'}]}));
    render(<WorkspaceGitPanel workspacePath={path} />);fireEvent.click(await screen.findByRole('button',{name:/binary.bin/}));
    expect(await screen.findByText('Binary file: text diff unavailable.')).toBeInTheDocument();
    expect(screen.getByText('Diff exceeds the preview limit. Review the full file locally.')).toBeInTheDocument();
  });
  it('captures a checkpoint and requires explicit file-restore confirmation', async () => {
    const checkpoint={id:'checkpoint',label:'Before edits',createdAt:1};
    apiFetch.mockImplementation(async (url,options)=>options?.method==='POST'?reply(checkpoint):reply(url.includes('/status')?{branch:'main',files:[],managed:true}:[]));
    render(<WorkspaceGitPanel workspacePath={path}/>);await screen.findByText('No changed files in this view.');
    fireEvent.change(screen.getByLabelText('Checkpoint label'),{target:{value:'Before edits'}});
    fireEvent.click(screen.getByRole('button',{name:'Save checkpoint'}));
    fireEvent.click(await screen.findByRole('button',{name:'Restore Before edits'}));
    expect(screen.getByText(/Restoring files does not rewind the agent conversation/)).toBeInTheDocument();
    expect(apiFetch.mock.calls.filter(([url])=>url.includes('/restore'))).toEqual([]);
    fireEvent.click(screen.getByRole('button',{name:'Restore files'}));
    await waitFor(()=>expect(apiFetch.mock.calls.some(([url])=>url.includes('/restore'))).toBe(true));
  });
  it('archives a checkout without starting it and reactivates the retained task', async () => {
    let currentTree = {...tree, archived:false};
    const onStartTask = vi.fn();
    apiFetch.mockImplementation(async (url,options) => {
      if (url.endsWith('/archive')) { currentTree = {...currentTree,archived:true}; return reply(currentTree); }
      if (url.endsWith('/reactivate')) { currentTree = {...currentTree,archived:false}; return reply(currentTree); }
      return reply(url.includes('/worktrees') ? [currentTree] : url.includes('/status') ? {branch:'main',files:[]} : []);
    });
    render(<WorkspaceGitPanel workspacePath={path} onStartTask={onStartTask} />);
    fireEvent.click(await screen.findByRole('button',{name:'Archive Fix example'}));
    await screen.findByRole('button',{name:'Reactivate Fix example'});
    expect(screen.queryByRole('button',{name:'Start Fix example'})).not.toBeInTheDocument();
    expect(onStartTask).not.toHaveBeenCalled();
    expect(apiFetch.mock.calls.find(([url])=>url.endsWith('/archive'))).toEqual([
      '/api/workspace/git/worktrees/archive',{method:'POST',body:{path,worktreeId:tree.id}}
    ]);
    fireEvent.click(screen.getByRole('button',{name:'Reactivate Fix example'}));
    expect(await screen.findByRole('button',{name:'Start Fix example'})).toBeEnabled();
  });
  it('reports creation failure without starting a task', async () => {
    apiFetch.mockImplementation(async (url,options)=>options?.method==='POST'?{ok:false,json:async()=>({error:'Base does not exist'})}:reply(url.includes('/status')?{branch:'main',files:[]}:[]));
    render(<WorkspaceGitPanel workspacePath={path}/>);await screen.findByText('No changed files in this view.');
    fireEvent.change(screen.getByLabelText('Task name'),{target:{value:'Fix'}});fireEvent.click(screen.getByRole('button',{name:'Create isolated task'}));
    expect(await screen.findByRole('alert')).toHaveTextContent('Base does not exist');
  });
});

it('ends failed diff loading and allows retrying the selected file', async () => {
  let failDiff = true;
  apiFetch.mockImplementation(async url => {
    if (url.includes('/diff')) return failDiff ? { ok: false, json: async () => ({ error: 'Diff unavailable' }) } : reply({ patch: '+ recovered' });
    if (url.includes('/worktrees') || url.includes('/checkpoints')) return reply([]);
    return reply({ branch: 'fixture', files: [{ path: 'fixture.txt', status: 'M' }] });
  });
  render(<WorkspaceGitPanel workspacePath={path} />);
  fireEvent.click(await screen.findByRole('button', { name: /fixture.txt/ }));
  await screen.findByText('Diff unavailable');
  expect(screen.queryByText('Loading diff…')).not.toBeInTheDocument();
  failDiff = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry diff' }));
  expect(await screen.findByText('recovered')).toHaveClass('diff-added');
});
