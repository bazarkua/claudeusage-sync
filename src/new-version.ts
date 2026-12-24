import { z } from "zod";

const REGISTRY = "https://registry.npmjs.org/claudeusage-sync/latest";
const ANSWER_LIMIT_MS = 1_500;

// Compares versions such as 0.4.5 and 0.10.0 number by number. As text, 0.10.0 would come first.
export function isNewer(version: string, than: string): boolean {
  return version.localeCompare(than, "en", { numeric: true }) > 0;
}

// Asks npm for the newest version. A sync must never fail or wait because of this question, so
// every problem counts as "not known".
export async function newestVersion(): Promise<string | undefined> {
  try {
    const response = await fetch(REGISTRY, { signal: AbortSignal.timeout(ANSWER_LIMIT_MS) });
    return z.object({ version: z.string() }).parse(await response.json()).version;
  } catch {
    return;
  }
}
