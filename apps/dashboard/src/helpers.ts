import {
  LIMITS,
  type CommitSlot,
  type LineRange,
  type Member,
  type Warning,
} from "@proconnect/protocol";

const LEVEL_RANK: Record<Warning["level"], number> = {
  red: 0,
  yellow: 1,
  green: 2,
};

/**
 * Normalizes a user-typed room code (strips whitespace, uppercases, caps length).
 */
export function normalizeRoomCodeInput(raw: string): string {
  return raw.replace(/\s+/g, "").toUpperCase().slice(0, LIMITS.ROOM_CODE_LENGTH);
}

/**
 * Chooses the default server URL: localhost:3001 when running under Vite dev server,
 * otherwise same origin so single-host deployments work with zero config.
 */
export function resolveDefaultServerUrl(origin: string, port: string): string {
  if (port === "5173" || port === "4173") {
    return "http://localhost:3001";
  }
  return origin.replace(/\/+$/, "");
}

export function validateDashboardServerUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Server URL cannot be empty." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Invalid server URL: "${trimmed}".` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Server URL must start with http:// or https://." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Embedded credentials are not allowed in server URL." };
  }
  return { ok: true, url: parsed.toString().replace(/\/+$/, "") };
}

/**
 * Sorts online members before offline members, then alphabetically by display name.
 */
export function sortMembersOnlineFirst(members: readonly Member[]): Member[] {
  return [...members].sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });
  });
}

/**
 * Sorts warnings red first, then yellow, then green, with deterministic tie-breakers.
 */
export function sortWarningsBySeverity(warnings: readonly Warning[]): Warning[] {
  return [...warnings].sort((a, b) => {
    const rankDiff = LEVEL_RANK[a.level] - LEVEL_RANK[b.level];
    if (rankDiff !== 0) return rankDiff;
    const pathDiff = (a.path ?? "").localeCompare(b.path ?? "");
    if (pathDiff !== 0) return pathDiff;
    return a.message.localeCompare(b.message);
  });
}

export interface FormattedWarning {
  level: Warning["level"];
  label: string;
  headline: string;
  people: string;
  path: string | null;
}

/**
 * Formats a warning into plain human-readable text naming the file and both people.
 */
export function formatWarning(
  warning: Warning,
  members: readonly Member[],
): FormattedWarning {
  const nameById = new Map(members.map((m) => [m.memberId, m.displayName]));
  const names = warning.memberIds.map((id) => nameById.get(id) ?? "Unknown");
  const people = names.length > 0 ? names.join(" and ") : "Unknown members";

  let label: string;
  if (warning.level === "red") {
    label = warning.type === "near_ranges" ? "Near overlap" : "Overlap";
  } else if (warning.type === "branch_mismatch") {
    label = "Branch mismatch";
  } else if (warning.type === "stale_head") {
    label = "Stale commit";
  } else if (warning.type === "untracked_file") {
    label = "Untracked";
  } else if (warning.type === "no_ranges") {
    label = "Shared file";
  } else {
    label = "Same file";
  }

  let headline = warning.message;
  if (warning.path && names.length >= 2) {
    const pair = `${names[0]} and ${names[1]}`;
    if (warning.type === "overlapping_ranges") {
      headline = `${pair} are editing overlapping lines in ${warning.path}.`;
    } else if (warning.type === "near_ranges") {
      headline = `${pair} are editing lines right next to each other in ${warning.path}.`;
    } else if (warning.type === "untracked_file") {
      headline = `${pair} both have ${warning.path} (at least one side is untracked).`;
    } else if (warning.type === "no_ranges") {
      headline = `${pair} are both editing ${warning.path}.`;
    } else if (warning.type === "same_file") {
      headline = `${pair} are editing different sections of ${warning.path}.`;
    }
  }

  return {
    level: warning.level,
    label,
    headline,
    people,
    path: warning.path,
  };
}

export interface FormattedCommitSlot {
  status: "free" | "held";
  headline: string;
  holderName: string | null;
  queueNames: string[];
}

export function formatCommitSlot(
  commitSlot: CommitSlot,
  members: readonly Member[],
): FormattedCommitSlot {
  const nameById = new Map(members.map((m) => [m.memberId, m.displayName]));
  const holderName = commitSlot.holderMemberId
    ? nameById.get(commitSlot.holderMemberId) ?? "Unknown"
    : null;
  const queueNames = commitSlot.queue.map((id) => nameById.get(id) ?? "Unknown");

  if (!holderName) {
    return {
      status: "free",
      headline: "Slot is free",
      holderName: null,
      queueNames: [],
    };
  }

  return {
    status: "held",
    headline: `${holderName} holds the commit slot`,
    holderName,
    queueNames,
  };
}

export function formatRangeList(ranges: readonly LineRange[]): string {
  if (ranges.length === 0) return "whole file";
  return ranges
    .map((r) => (r.startLine === r.endLine ? `L${r.startLine}` : `L${r.startLine}–${r.endLine}`))
    .join(", ");
}

export function isRoomGoneError(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes("was not found") || lower.includes("has expired");
}
