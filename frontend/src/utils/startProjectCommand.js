import { apiFetch } from './api';

// Types a project's start command into a terminal session. Resolves to an error message, or '' on success.
export async function startProjectCommand(terminalSessionId, command, fetcher = apiFetch) {
  if (!terminalSessionId) return 'Open a terminal first, then start the project.';
  if (!command) return '';
  try {
    const response = await fetcher(`/api/terminal/${encodeURIComponent(terminalSessionId)}/input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: `${command}\r` }),
    });
    return response?.ok === false ? `The start command could not be sent (${response.status}).` : '';
  } catch (error) {
    return error?.message || 'The start command could not be sent.';
  }
}
