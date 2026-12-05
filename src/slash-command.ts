/** A user command is only a line that starts with a slash. Ordinary sentences are never commands. */
export function slashCommand(raw: string): { name: string; rest: string } | undefined {
  const message = raw.trim().replace(/[。！!？?]+$/u, '').trim();
  const match = /^\/([A-Za-z][A-Za-z0-9-]*)(?:\s+([\s\S]+))?$/.exec(message);
  if (!match) return;
  return { name: match[1]!.toLowerCase(), rest: (match[2] ?? '').trim() };
}
