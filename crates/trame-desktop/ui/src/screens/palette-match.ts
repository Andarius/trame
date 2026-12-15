export const commands = [
  ["board", "Sessions board"],
  ["list", "Sessions list"],
  ["graph", "Sessions graph"],
  ["timeline", "Timeline"],
  ["explore", "Explore reports and files"],
  ["insights", "Insights"],
  ["due", "Due todos"],
  ["settings", "Settings"],
  ["diagnostics", "Diagnostics"],
  ["whats-new", "What's new"],
  ["New session", "New session"],
  ["New database", "New database"],
] as const;

export function matchingCommands(input: string) {
  const words = input.trim().replace(/^>/, "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length && !input.trim().startsWith(">")) return [];
  return commands.filter(([route, title]) =>
    words.every((word) => (title + " " + route).toLowerCase().includes(word)),
  );
}
