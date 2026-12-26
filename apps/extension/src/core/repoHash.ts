import { createHash } from "node:crypto";

const SCP_SSH_REGEX = /^(?:[^@\s/]+@)?([^:\s/]+):(.+)$/;
const CASE_INSENSITIVE_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org"]);

/**
 * Normalizes a Git origin URL into a canonical host/path key so HTTPS, HTTP,
 * git://, ssh://, and SCP-style SSH URLs for the same repo hash identically.
 * Strips all embedded credentials and standard ports (22, 80, 443, 9418).
 * Lowercases the repo path only for known case-insensitive hosts
 * (github.com, gitlab.com, bitbucket.org) and preserves casing for all others.
 * Never send the output of this function over the network — only its hash.
 */
export function normalizeRemoteUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Handle standard scheme URLs (https://, http://, ssh://, git://).
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }

    const hostname = parsed.hostname.toLowerCase();
    if (!hostname) return null;

    const port = parsed.port;
    const isStandardPort =
      !port ||
      (parsed.protocol === "https:" && port === "443") ||
      (parsed.protocol === "http:" && port === "80") ||
      (parsed.protocol === "ssh:" && port === "22") ||
      (parsed.protocol === "git:" && port === "9418");
    const hostPart = isStandardPort ? hostname : `${hostname}:${port}`;

    const repoPath = normalizeRepoPath(parsed.pathname, hostname);
    if (!repoPath) return null;

    return `${hostPart}/${repoPath}`;
  }

  // Handle SCP-style SSH syntax: git@github.com:org/repo.git
  const scpMatch = SCP_SSH_REGEX.exec(trimmed);
  if (scpMatch) {
    const hostname = scpMatch[1]!.toLowerCase();
    const repoPath = normalizeRepoPath(scpMatch[2]!, hostname);
    if (!hostname || !repoPath) return null;
    return `${hostname}/${repoPath}`;
  }

  return null;
}

function normalizeRepoPath(rawPath: string, hostname: string): string {
  const cleaned = rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  return CASE_INSENSITIVE_HOSTS.has(hostname) ? cleaned.toLowerCase() : cleaned;
}

/**
 * Computes the 16-hex-char SHA-256 repoHash.
 * Uses the normalized origin URL if present, otherwise falls back to the root commit SHA.
 */
export function computeRepoHash(
  originUrl: string | null,
  rootCommitSha: string | null,
): string | null {
  const normalizedRemote = originUrl ? normalizeRemoteUrl(originUrl) : null;
  const seed = normalizedRemote ?? rootCommitSha?.trim().toLowerCase() ?? "";
  if (!seed) return null;

  return createHash("sha256").update(seed).digest("hex").slice(0, 16);
}
