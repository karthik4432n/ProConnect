import {
  LIMITS,
  normalizePath,
  type FileClaim,
  type LineRange,
} from "@proconnect/protocol";
import { isIgnoredPath } from "./paths.js";

export interface BuildClaimsInput {
  activeFile: string | null;
  changedPaths: readonly string[];
  untrackedPaths: readonly string[];
  diffRangesByPath: ReadonlyMap<string, readonly LineRange[]>;
  dirtyFiles: ReadonlyMap<string, readonly LineRange[]>;
  gitIgnoredPaths?: ReadonlySet<string>;
}

/**
 * Sorts and merges overlapping line ranges to keep payloads compact.
 */
export function mergeLineRanges(ranges: readonly LineRange[]): LineRange[] {
  const valid = ranges
    .filter(
      (r) =>
        Number.isSafeInteger(r.startLine) &&
        Number.isSafeInteger(r.endLine) &&
        r.startLine >= 1 &&
        r.endLine >= r.startLine,
    )
    .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);

  const merged: LineRange[] = [];
  for (const range of valid) {
    const prev = merged[merged.length - 1];
    if (!prev || range.startLine > prev.endLine) {
      merged.push({ startLine: range.startLine, endLine: range.endLine });
    } else if (range.endLine > prev.endLine) {
      prev.endLine = range.endLine;
    }
  }
  return merged;
}

/**
 * Builds metadata-only FileClaim objects capped to protocol limits.
 * Always excludes .env*, ignored dirs (.git, node_modules, dist, coverage),
 * and any path reported as git-ignored.
 */
export function buildFileClaims(input: BuildClaimsInput): FileClaim[] {
  const gitIgnored = new Set<string>();
  if (input.gitIgnoredPaths) {
    for (const p of input.gitIgnoredPaths) {
      gitIgnored.add(normalizePath(p));
    }
  }

  const isExcluded = (normalizedPath: string): boolean => {
    if (!normalizedPath) return true;
    if (normalizedPath.length > LIMITS.MAX_PATH_LENGTH) return true;
    if (isIgnoredPath(normalizedPath)) return true;
    if (gitIgnored.has(normalizedPath)) return true;
    return false;
  };

  const untrackedSet = new Set<string>();
  for (const p of input.untrackedPaths) {
    const n = normalizePath(p);
    if (!isExcluded(n)) untrackedSet.add(n);
  }

  const claimsMap = new Map<string, FileClaim>();
  const ensureClaim = (rawPath: string): FileClaim | null => {
    const path = normalizePath(rawPath);
    if (isExcluded(path)) return null;
    let claim = claimsMap.get(path);
    if (!claim) {
      claim = {
        path,
        ranges: [],
        untracked: untrackedSet.has(path),
        unsaved: false,
      };
      claimsMap.set(path, claim);
    }
    return claim;
  };

  for (const p of input.changedPaths) {
    ensureClaim(p);
  }
  for (const p of untrackedSet) {
    ensureClaim(p);
  }
  for (const [p, ranges] of input.diffRangesByPath) {
    const claim = ensureClaim(p);
    if (claim) {
      claim.ranges.push(...ranges);
    }
  }
  for (const [p, ranges] of input.dirtyFiles) {
    const claim = ensureClaim(p);
    if (claim) {
      claim.unsaved = true;
      claim.ranges.push(...ranges);
    }
  }

  const activeNormalized = input.activeFile ? normalizePath(input.activeFile) : null;

  const claims = Array.from(claimsMap.values()).map((claim) => ({
    ...claim,
    ranges: mergeLineRanges(claim.ranges).slice(0, LIMITS.MAX_RANGES_PER_FILE),
  }));

  // Prioritize active file, then unsaved files, then deterministic path order.
  claims.sort((a, b) => {
    const aActive = activeNormalized !== null && a.path === activeNormalized ? 0 : 1;
    const bActive = activeNormalized !== null && b.path === activeNormalized ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    if (a.unsaved !== b.unsaved) return a.unsaved ? -1 : 1;
    return a.path.localeCompare(b.path);
  });

  return claims.slice(0, LIMITS.MAX_FILES_PER_UPDATE);
}

/**
 * Normalizes activeFile and returns null if it matches .env* or ignored paths.
 */
export function sanitizeActiveFile(
  rawPath: string | null,
  gitIgnoredPaths?: ReadonlySet<string>,
): string | null {
  if (!rawPath) return null;
  const normalized = normalizePath(rawPath);
  if (!normalized || normalized.length > LIMITS.MAX_PATH_LENGTH) return null;
  if (isIgnoredPath(normalized)) return null;
  if (gitIgnoredPaths && gitIgnoredPaths.has(normalized)) return null;
  return normalized;
}
