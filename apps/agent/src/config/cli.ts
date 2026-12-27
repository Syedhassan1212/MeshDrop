export function parseArgs(argv: string[]): {
  command: string;
  flags: Record<string, string | boolean>;
} {
  const command = argv[0] ?? "help";
  const flags: Record<string, string | boolean> = {};

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token || !token.startsWith("--")) continue;
    const eqIndex = token.indexOf("=");
    if (eqIndex !== -1) {
      const key = token.slice(2, eqIndex);
      const val = token.slice(eqIndex + 1);
      flags[key] = val;
    } else {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    }
  }

  return { command, flags };
}

export function getStringFlag(
  flags: Record<string, string | boolean>,
  key: string,
  fallback?: string,
): string | undefined {
  const val = flags[key];
  if (typeof val === "string") return val;
  return fallback;
}

export function getNumberFlag(
  flags: Record<string, string | boolean>,
  key: string,
  fallback: number,
): number {
  const val = flags[key];
  if (typeof val !== "string") return fallback;
  const parsed = Number(val);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid numeric value for --${key}: ${val}`);
  }
  return parsed;
}
