// Removing a project card moves its remaining threads to Done first, so none are left without a card.
// The card stays if any thread can't be moved; the returned error explains why.
export async function removeProjectCard({ card, sessions, archiveSession, removeProject, confirm = message => window.confirm(message) }) {
  const ids = [...new Set(sessions.filter(session => !session.thread?.archived).map(session => session.id))];
  if (ids.length && !confirm(`Remove ${card.projectName}? Its ${ids.length} ${ids.length === 1 ? 'thread moves' : 'threads move'} to Done.`)) {
    return { removed: false, error: '' };
  }
  const results = await Promise.allSettled(ids.map(id => archiveSession(id)));
  const failed = results.filter(result => result.status === 'rejected' || result.value === false);
  if (failed.length) {
    const reason = failed.find(result => result.status === 'rejected')?.reason?.message || '';
    return { removed: false, error: `Couldn't move ${failed.length} of ${ids.length} threads to Done, so ${card.projectName} stays. ${reason}`.trim() };
  }
  removeProject(card.projectPath);
  return { removed: true, error: '' };
}
