// Extract an identifier only. The server constructs the URL and never accepts a shell command.
export function githubCloneRepository(input) {
  const text = input.trim();
  if (text.length > 220) return null;
  const match = text.match(/^(?:(?:git +clone +)?(?:https:\/\/github\.com\/|git@github\.com:)|gh +repo +clone +(?:https:\/\/github\.com\/)?)([a-zA-Z0-9][a-zA-Z0-9-]{0,38})\/([a-zA-Z0-9_][a-zA-Z0-9_.-]{0,103})\/?$/);
  if (!match) return null;
  const name = match[2].replace(/\.git$/, '');
  return name.length <= 100 && !name.endsWith('.') ? match[1] + '/' + name : null;
}
