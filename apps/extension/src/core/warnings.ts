import type { RoomState, Warning } from "@proconnect/protocol";

export const RED_WARNING_THROTTLE_MS = 60_000;

const LEVEL_PRIORITY: Record<Warning["level"], number> = {
  red: 0,
  yellow: 1,
  green: 2,
};

export function filterWarningsForMember(
  warnings: readonly Warning[],
  memberId: string,
): Warning[] {
  return warnings.filter((w) => w.memberIds.includes(memberId));
}

export function getWorstWarning(warnings: readonly Warning[]): Warning | null {
  if (warnings.length === 0) return null;
  let worst = warnings[0]!;
  for (let i = 1; i < warnings.length; i++) {
    const candidate = warnings[i]!;
    if (LEVEL_PRIORITY[candidate.level] < LEVEL_PRIORITY[worst.level]) {
      worst = candidate;
    }
  }
  return worst;
}

function shortWarningLabel(warning: Warning): string {
  const filePart = warning.path ? warning.path.split("/").pop() ?? warning.path : null;
  switch (warning.type) {
    case "overlapping_ranges":
      return filePart ? `Overlap: ${filePart}` : "Overlapping edits";
    case "near_ranges":
      return filePart ? `Near: ${filePart}` : "Near edits";
    case "same_file":
      return filePart ? `Same file: ${filePart}` : "Same file";
    case "untracked_file":
      return filePart ? `Untracked: ${filePart}` : "Untracked file";
    case "no_ranges":
      return filePart ? `Editing: ${filePart}` : "Shared file";
    case "stale_head":
      return "Stale commit";
    case "branch_mismatch":
      return "Branch mismatch";
    default:
      return "Conflict";
  }
}

export interface StatusBarPresentation {
  text: string;
  tooltip: string;
  severity: "green" | "yellow" | "red";
}

export function formatStatusBar(
  state: RoomState,
  memberId: string,
): StatusBarPresentation {
  const onlineCount = state.members.filter((m) => m.online).length;
  const mine = filterWarningsForMember(state.warnings, memberId);
  const worst = getWorstWarning(mine);

  let holderSuffix = "";
  const holderId = state.commitSlot.holderMemberId;
  if (holderId && holderId !== memberId) {
    const holder = state.members.find((m) => m.memberId === holderId);
    const holderName = holder?.displayName ?? "teammate";
    holderSuffix = ` · slot: ${holderName}`;
  } else if (holderId === memberId) {
    holderSuffix = " · slot: you";
  }

  if (!worst || worst.level === "green") {
    return {
      text: `$(radar) ${state.roomCode} (${onlineCount})${holderSuffix}`,
      tooltip: `ProConnect room ${state.roomCode} — ${onlineCount} online, all clear. Click for details.`,
      severity: "green",
    };
  }

  const label = shortWarningLabel(worst);
  if (worst.level === "red") {
    return {
      text: `$(flame) ${state.roomCode} · ${label}${holderSuffix}`,
      tooltip: `ProConnect conflict: ${worst.message}`,
      severity: "red",
    };
  }

  return {
    text: `$(warning) ${state.roomCode} · ${label}${holderSuffix}`,
    tooltip: `ProConnect warning: ${worst.message}`,
    severity: "yellow",
  };
}

/**
 * Throttles red conflict notifications to once per (file + teammates) per 60s.
 * Yellow warnings and warnings not involving the current member are never returned.
 */
export class WarningNotificationThrottle {
  private readonly lastNotifiedAt = new Map<string, number>();
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(options?: { windowMs?: number; now?: () => number }) {
    this.windowMs = options?.windowMs ?? RED_WARNING_THROTTLE_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  private keyFor(warning: Warning, memberId: string): string {
    const teammates = warning.memberIds
      .filter((id) => id !== memberId)
      .sort()
      .join(",");
    const target = warning.path ?? warning.type;
    return `${target}::${teammates}`;
  }

  collectToNotify(warnings: readonly Warning[], memberId: string): Warning[] {
    const nowMs = this.now();
    const toNotify: Warning[] = [];

    for (const warning of warnings) {
      if (warning.level !== "red") continue;
      if (!warning.memberIds.includes(memberId)) continue;

      const key = this.keyFor(warning, memberId);
      const last = this.lastNotifiedAt.get(key);
      if (last !== undefined && nowMs - last < this.windowMs) {
        continue;
      }

      this.lastNotifiedAt.set(key, nowMs);
      toNotify.push(warning);
    }

    return toNotify;
  }

  reset(): void {
    this.lastNotifiedAt.clear();
  }
}
