// Never persist query strings, fragments, or Linear's optional issue title.
export function parseWorkItemLink(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\r\n\t]/.test(value)) return null;
  const path = value.trim().split(/[?#]/, 1)[0];
  const gitlab = /^https:\/\/gitlab\.com\/((?:[a-z0-9_][a-z0-9_.-]*\/)+[a-z0-9_][a-z0-9_.-]*)\/-\/merge_requests\/([1-9]\d*)\/?$/i.exec(path);
  if (gitlab) {
    const [, project, number] = gitlab;
    return { label: `GitLab · ${project} !${number}`, url: `https://gitlab.com/${project}/-/merge_requests/${number}` };
  }
  const linear = /^https:\/\/linear\.app\/([a-z0-9][a-z0-9-]*)\/issue\/([a-z][a-z0-9]*-[1-9]\d*)(?:\/[a-z0-9_-]+)?\/?$/i.exec(path);
  if (!linear) return null;
  const workspace = linear[1].toLowerCase();
  const issue = linear[2].toUpperCase();
  return { label: `Linear · ${workspace} ${issue}`, url: `https://linear.app/${workspace}/issue/${issue}` };
}
