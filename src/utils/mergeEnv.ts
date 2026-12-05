function envValue(value: string): string {
  if (/^[A-Za-z0-9_./:@-]*$/.test(value)) return value;
  if (!value.includes("'")) return "'" + value + "'";
  return JSON.stringify(value);
}

/** Preserve comments and unrelated entries when updating individual variables. */
export function mergeEnv(text: string, updates: Record<string, string>): string {
  const remaining = new Map(Object.entries(updates));
  const lines = text ? text.replace(/\r\n/g, "\n").split("\n") : [];
  const output = lines.map(line => {
    const key = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
    if (!key || !Object.hasOwn(updates, key)) return line;
    remaining.delete(key);
    return `${key}=${envValue(updates[key]!)}`;
  });
  while (output.length > 0 && output[output.length - 1] === "") output.pop();
  if (output.length && remaining.size) output.push("");
  for (const [key, value] of remaining) output.push(`${key}=${envValue(value)}`);
  return output.join("\n") + "\n";
}
