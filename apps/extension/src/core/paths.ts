import { LIMITS, normalizePath } from "@proconnect/protocol";

const IGNORED_SEGMENTS = new Set([".git", ".vscode", "node_modules", "dist", "coverage"]);
const CONTROL_CHARS_REGEX = /[\x00-\x1f\x7f]/g;
const WINDOWS_DRIVE_REGEX = /^[a-zA-Z]:\//;

/**
 * Converts a file path (Windows or POSIX, absolute or relative) to a
 * normalized POSIX path relative to repoRoot. Returns null if the path
 * escapes repoRoot or is empty.
 */
export function toRepoRelativePath(filePath: string, repoRoot: string): string | null {
  const cleanFile = normalizeSlashes(filePath);
  const cleanRoot = normalizeSlashes(repoRoot).replace(/\/+$/, "");

  if (!cleanFile) return null;

  // Compare case-insensitively on Windows drive letters and normalize root prefix.
  const fileIsWinAbs = WINDOWS_DRIVE_REGEX.test(cleanFile);
  const rootIsWinAbs = WINDOWS_DRIVE_REGEX.test(cleanRoot);

  let relative: string;
  if (fileIsWinAbs && rootIsWinAbs) {
    const fileLower = cleanFile.toLowerCase();
    const rootLower = cleanRoot.toLowerCase();
    if (fileLower === rootLower) return null;
    if (!fileLower.startsWith(`${rootLower}/`)) {
      return null;
    }
    relative = cleanFile.slice(cleanRoot.length + 1);
  } else if (cleanFile.startsWith("/") && cleanRoot.startsWith("/")) {
    if (cleanFile === cleanRoot) return null;
    if (!cleanFile.startsWith(`${cleanRoot}/`)) {
      return null;
    }
    relative = cleanFile.slice(cleanRoot.length + 1);
  } else if (fileIsWinAbs || cleanFile.startsWith("/")) {
    // Absolute path that does not match repoRoot's form.
    return null;
  } else {
    relative = cleanFile;
  }

  // Normalize leading ./ and repeated slashes, resolve harmless internal segments.
  const parts = normalizePath(relative).split("/");
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (resolved.length === 0) {
        // Escapes repo root.
        return null;
      }
      resolved.pop();
      continue;
    }
    resolved.push(part);
  }

  if (resolved.length === 0) return null;
  return resolved.join("/");
}

function normalizeSlashes(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
}

/**
 * Returns true for any file matching .env* (e.g. .env, .env.local, apps/api/.env.production).
 * Matches case-insensitively.
 */
export function isEnvFile(relativePath: string): boolean {
  const normalized = normalizePath(relativePath);
  const lastSlash = normalized.lastIndexOf("/");
  const basename = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
  return basename.toLowerCase().startsWith(".env");
}

/**
 * Returns true if the path lives inside an always-ignored directory
 * (.git, .vscode, node_modules, dist, coverage) or matches .env*.
 */
export function isIgnoredPath(relativePath: string): boolean {
  const normalized = normalizePath(relativePath);
  if (!normalized) return true;
  if (isEnvFile(normalized)) return true;

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (IGNORED_SEGMENTS.has(segment.toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function sanitizeDisplayName(raw: string): string {
  return raw
    .replace(CONTROL_CHARS_REGEX, "")
    .trim()
    .slice(0, LIMITS.MAX_DISPLAY_NAME_LENGTH)
    .trim();
}

export function sanitizeIntent(raw: string): string {
  return raw
    .replace(CONTROL_CHARS_REGEX, " ")
    .trim()
    .slice(0, LIMITS.MAX_INTENT_LENGTH)
    .trim();
}

export type ServerUrlValidation =
  | { ok: true; url: string }
  | { ok: false; error: string };

/**
 * Validates proconnect.serverUrl before attempting a connection.
 * Only http:// and https:// URLs without embedded credentials are permitted.
 */
export function validateServerUrl(raw: string): ServerUrlValidation {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Server URL is empty. Set proconnect.serverUrl in settings." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Invalid ProConnect server URL: "${trimmed}".` };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: `Invalid ProConnect server URL "${trimmed}": must start with http:// or https://.`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: `Invalid ProConnect server URL "${trimmed}": embedded credentials are not allowed.`,
    };
  }

  // Strip trailing slash for consistent Socket.IO connection base URL.
  const normalized = parsed.toString().replace(/\/+$/, "");
  return { ok: true, url: normalized };
}
