import { randomUUID } from "node:crypto";
import { chmod, rename, rm, writeFile } from "node:fs/promises";

// Replaces a whole file in one step. A plain writeFile empties the file first, so another process
// can read half of it, and a crash can leave it broken. Here others see the old text or the new one.
export async function replaceFile(path: string, text: string, mode: number): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { mode });
    // writeFile leaves out the permissions that the umask forbids. chmod sets exactly this mode.
    await chmod(temporary, mode);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
