import { CONFLICT_THRESHOLDS } from "./constants.js";
import { normalizePath, type FileClaim, type LineRange, type Member, type Warning } from "./schemas.js";

interface MergedClaim {
  path: string;
  ranges: LineRange[];
  untracked: boolean;
  unsaved: boolean;
}

/**
 * Counts the number of untouched lines strictly between two line ranges.
 * Returns -1 when the ranges overlap.
 * Examples:
 *  - [1, 10] and [10, 20] -> -1 (overlap)
 *  - [1, 10] and [11, 20] -> 0  (adjacent, 0 lines between)
 *  - [1, 10] and [14, 20] -> 3  (lines 11, 12, 13 between)
 *  - [1, 10] and [15, 20] -> 4  (lines 11, 12, 13, 14 between)
 */
export function getLineGap(a: LineRange, b: LineRange): number {
  if (a.startLine <= b.endLine && b.startLine <= a.endLine) {
    return -1;
  }
  const laterStart = Math.max(a.startLine, b.startLine);
  const earlierEnd = Math.min(a.endLine, b.endLine);
  return laterStart - earlierEnd - 1;
}

function mergeClaimsByPath(files: readonly FileClaim[]): Map<string, MergedClaim> {
  const byPath = new Map<string, MergedClaim>();
  for (const claim of files) {
    const path = normalizePath(claim.path);
    const existing = byPath.get(path);
    if (!existing) {
      byPath.set(path, {
        path,
        ranges: [...claim.ranges],
        untracked: claim.untracked,
        unsaved: claim.unsaved,
      });
    } else {
      existing.ranges.push(...claim.ranges);
      existing.untracked = existing.untracked || claim.untracked;
      existing.unsaved = existing.unsaved || claim.unsaved;
    }
  }
  return byPath;
}

function formatRange(range: LineRange): string {
  return range.startLine === range.endLine
    ? `${range.startLine}`
    : `${range.startLine}-${range.endLine}`;
}

function compareFileClaims(
  memberA: Member,
  memberB: Member,
  claimA: MergedClaim,
  claimB: MergedClaim,
): Warning {
  const memberIds = [memberA.memberId, memberB.memberId].sort();
  const path = claimA.path;

  if (claimA.untracked || claimB.untracked) {
    return {
      level: "yellow",
      type: "untracked_file",
      memberIds,
      path,
      message: `${memberA.displayName} and ${memberB.displayName} are both editing ${path}, and at least one side has it untracked.`,
    };
  }

  if (claimA.ranges.length === 0 || claimB.ranges.length === 0) {
    return {
      level: "yellow",
      type: "no_ranges",
      memberIds,
      path,
      message: `${memberA.displayName} and ${memberB.displayName} are both editing ${path} (line ranges not reported by both sides).`,
    };
  }

  let minGap = Number.POSITIVE_INFINITY;
  let closestA: LineRange | null = null;
  let closestB: LineRange | null = null;

  for (const rangeA of claimA.ranges) {
    for (const rangeB of claimB.ranges) {
      const gap = getLineGap(rangeA, rangeB);
      if (gap < minGap) {
        minGap = gap;
        closestA = rangeA;
        closestB = rangeB;
      }
      if (minGap === -1) break;
    }
    if (minGap === -1) break;
  }

  if (minGap < 0) {
    const rangeDetail =
      closestA && closestB
        ? ` (lines ${formatRange(closestA)} vs ${formatRange(closestB)})`
        : "";
    return {
      level: "red",
      type: "overlapping_ranges",
      memberIds,
      path,
      message: `Overlapping edits in ${path} between ${memberA.displayName} and ${memberB.displayName}${rangeDetail}.`,
    };
  }

  if (minGap <= CONFLICT_THRESHOLDS.NEAR_LINE_GAP) {
    const rangeDetail =
      closestA && closestB
        ? ` (${minGap} line${minGap === 1 ? "" : "s"} apart: ${formatRange(closestA)} vs ${formatRange(closestB)})`
        : "";
    return {
      level: "red",
      type: "near_ranges",
      memberIds,
      path,
      message: `Near-overlapping edits in ${path} between ${memberA.displayName} and ${memberB.displayName}${rangeDetail}.`,
    };
  }

  return {
    level: "yellow",
    type: "same_file",
    memberIds,
    path,
    message: `${memberA.displayName} and ${memberB.displayName} are both editing ${path} in separate regions (${minGap} lines apart).`,
  };
}

const LEVEL_RANK: Record<Warning["level"], number> = {
  red: 0,
  yellow: 1,
  green: 2,
};

/**
 * Pure conflict radar function.
 * Compares every pair of online members and returns deterministic warnings.
 */
export function computeWarnings(members: readonly Member[]): Warning[] {
  const onlineMembers = members.filter((m) => m.online);
  const warnings: Warning[] = [];

  for (let i = 0; i < onlineMembers.length; i++) {
    const memberA = onlineMembers[i]!;
    const claimsA = mergeClaimsByPath(memberA.files);

    for (let j = i + 1; j < onlineMembers.length; j++) {
      const memberB = onlineMembers[j]!;
      const memberIds = [memberA.memberId, memberB.memberId].sort();

      // Rule 6: Different branches -> yellow branch-mismatch warning, no file warnings.
      if (memberA.branch !== memberB.branch) {
        warnings.push({
          level: "yellow",
          type: "branch_mismatch",
          memberIds,
          path: null,
          message: `${memberA.displayName} (${memberA.branch}) and ${memberB.displayName} (${memberB.branch}) are on different branches.`,
        });
        continue;
      }

      // Rule 5: Same branch, different headSha -> yellow warning.
      if (memberA.headSha !== memberB.headSha) {
        warnings.push({
          level: "yellow",
          type: "stale_head",
          memberIds,
          path: null,
          message: `${memberA.displayName} and ${memberB.displayName} are on different commits of ${memberA.branch} — someone is on an older commit.`,
        });
      }

      // Rules 1-4: Compare shared files.
      const claimsB = mergeClaimsByPath(memberB.files);
      for (const [path, claimA] of claimsA) {
        const claimB = claimsB.get(path);
        if (!claimB) continue;
        warnings.push(compareFileClaims(memberA, memberB, claimA, claimB));
      }
    }
  }

  warnings.sort((a, b) => {
    const levelDiff = LEVEL_RANK[a.level] - LEVEL_RANK[b.level];
    if (levelDiff !== 0) return levelDiff;
    const pathDiff = (a.path ?? "").localeCompare(b.path ?? "");
    if (pathDiff !== 0) return pathDiff;
    const typeDiff = a.type.localeCompare(b.type);
    if (typeDiff !== 0) return typeDiff;
    return a.memberIds.join(",").localeCompare(b.memberIds.join(","));
  });

  return warnings;
}
