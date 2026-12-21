import { isAbsolute } from "node:path";

/** Keep the supplied path verbatim, including spaces and symlink components. */
export function isWorkspacePath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && !value.includes("\0") && value.isWellFormed();
}
