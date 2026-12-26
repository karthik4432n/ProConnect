import { describe, expect, it } from "vitest";
import type { Member, Warning } from "@proconnect/protocol";
import {
  formatCommitSlot,
  formatRangeList,
  formatWarning,
  isRoomGoneError,
  normalizeRoomCodeInput,
  resolveDefaultServerUrl,
  sortMembersOnlineFirst,
  sortWarningsBySeverity,
  validateDashboardServerUrl,
} from "../helpers.js";

function makeMember(overrides: Partial<Member> & Pick<Member, "memberId" | "displayName">): Member {
  return {
    repoHash: "0123456789abcdef",
    branch: "main",
    headSha: "abcdef123456",
    activeFile: null,
    intent: "",
    files: [],
    lastSeenAt: 1_000,
    online: true,
    ...overrides,
  };
}

describe("dashboard helpers", () => {
  it("sorts online members first and alphabetically within each group", () => {
    const members = [
      makeMember({ memberId: "1", displayName: "Zoe", online: false }),
      makeMember({ memberId: "2", displayName: "Bob", online: true }),
      makeMember({ memberId: "3", displayName: "alice", online: true }),
      makeMember({ memberId: "4", displayName: "Aaron", online: false }),
    ];

    expect(sortMembersOnlineFirst(members).map((m) => m.displayName)).toEqual([
      "alice",
      "Bob",
      "Aaron",
      "Zoe",
    ]);
  });

  it("sorts and formats warnings with file and member names", () => {
    const alice = makeMember({ memberId: "a", displayName: "Alice" });
    const bob = makeMember({ memberId: "b", displayName: "Bob" });

    const yellow: Warning = {
      level: "yellow",
      type: "same_file",
      memberIds: ["a", "b"],
      path: "src/config.ts",
      message: "raw yellow",
    };
    const red: Warning = {
      level: "red",
      type: "overlapping_ranges",
      memberIds: ["a", "b"],
      path: "src/auth.ts",
      message: "raw red",
    };

    const sorted = sortWarningsBySeverity([yellow, red]);
    expect(sorted[0]?.level).toBe("red");
    expect(sorted[1]?.level).toBe("yellow");

    const formattedRed = formatWarning(red, [alice, bob]);
    expect(formattedRed.label).toBe("Overlap");
    expect(formattedRed.headline).toContain("Alice and Bob");
    expect(formattedRed.headline).toContain("src/auth.ts");

    const formattedYellow = formatWarning(yellow, [alice, bob]);
    expect(formattedYellow.label).toBe("Same file");
    expect(formattedYellow.headline).toContain("Alice and Bob");
    expect(formattedYellow.headline).toContain("src/config.ts");
  });

  it("formats free and held commit slot states with ordered queue names", () => {
    const alice = makeMember({ memberId: "a", displayName: "Alice" });
    const bob = makeMember({ memberId: "b", displayName: "Bob" });
    const carol = makeMember({ memberId: "c", displayName: "Carol" });

    expect(
      formatCommitSlot({ holderMemberId: null, queue: [], expiresAt: null }, [alice]),
    ).toEqual({
      status: "free",
      headline: "Slot is free",
      holderName: null,
      queueNames: [],
    });

    expect(
      formatCommitSlot(
        { holderMemberId: "a", queue: ["b", "c"], expiresAt: 9_999 },
        [alice, bob, carol],
      ),
    ).toEqual({
      status: "held",
      headline: "Alice holds the commit slot",
      holderName: "Alice",
      queueNames: ["Bob", "Carol"],
    });
  });

  it("handles room code input, server URL defaults, validation, and line ranges", () => {
    expect(normalizeRoomCodeInput(" ab cd 23 45 99 ")).toBe("ABCD2345");
    expect(resolveDefaultServerUrl("http://localhost:5173", "5173")).toBe(
      "http://localhost:3001",
    );
    expect(resolveDefaultServerUrl("https://proconnect-kr9a.onrender.com", "")).toBe(
      "https://proconnect-kr9a.onrender.com",
    );
    expect(validateDashboardServerUrl("https://example.com/")).toEqual({
      ok: true,
      url: "https://example.com",
    });
    expect(validateDashboardServerUrl("ftp://example.com").ok).toBe(false);
    expect(validateDashboardServerUrl("https://u:p@example.com").ok).toBe(false);
    expect(formatRangeList([])).toBe("whole file");
    expect(
      formatRangeList([
        { startLine: 5, endLine: 5 },
        { startLine: 10, endLine: 20 },
      ]),
    ).toBe("L5, L10–20");
    expect(isRoomGoneError('Room "ABCD2345" was not found.')).toBe(true);
    expect(isRoomGoneError('Room "ABCD2345" has expired due to inactivity.')).toBe(true);
    expect(isRoomGoneError("Rate limit exceeded")).toBe(false);
  });
});
