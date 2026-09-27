/** Model metadata is untrusted. A local model can report a filesystem path. */
export function publicModelId(value: string): string {
  const id = value.trim().toLowerCase();
  if (!id) return "";
  if (/\\|^[a-z]:|^\//i.test(id) || id.includes("..") || id.includes("@") || id.includes("://")) return "local-model";
  // Allow a provider/model pair, but never nested directory paths.
  if (!/^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/.test(id)) return "local-model";
  return id.slice(0, 128);
}
