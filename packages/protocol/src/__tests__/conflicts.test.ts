import { describe, expect, it } from "vitest";
import {
  LIMITS,
  PresenceUpdatePayloadSchema,
  RoomCreatePayloadSchema,
  RoomJoinPayloadSchema,
  computeWarnings,
  getLineGap,
  validatePayload,
  type Member,
} from "../index.js";

function makeMember(overrides: Partial<Member> & Pick<Member, "memberId" | "displayName">): Member {
  return {
    repoHash: "repo-abc123",
    branch: "main",
    headSha: "1111111",
    activeFile: null,
    intent: "",
    files: [],
    lastSeenAt: 1_000_000,
    online: true,
    ...overrides,
  };
}

describe("getLineGap", () => {
  it("returns -1 for overlapping ranges", () => {
    expect(getLineGap({ startLine: 1, endLine: 10 }, { startLine: 10, endLine: 20 })).toBe(-1);
    expect(getLineGap({ startLine: 5, endLine: 15 }, { startLine: 7, endLine: 9 })).toBe(-1);
  });

  it("counts exact untouched lines between ranges", () => {
    expect(getLineGap({ startLine: 1, endLine: 10 }, { startLine: 11, endLine: 20 })).toBe(0);
    expect(getLineGap({ startLine: 1, endLine: 10 }, { startLine: 14, endLine: 20 })).toBe(3);
    expect(getLineGap({ startLine: 1, endLine: 10 }, { startLine: 15, endLine: 20 })).toBe(4);
    // Order-independent
    expect(getLineGap({ startLine: 15, endLine: 20 }, { startLine: 1, endLine: 10 })).toBe(4);
  });
});

describe("computeWarnings", () => {
  it("produces no warnings when members edit different files", () => {
    const alice = makeMember({
      memberId: "a",
      displayName: "Alice",
      files: [{ path: "src/auth.ts", ranges: [{ startLine: 1, endLine: 20 }], untracked: false, unsaved: true }],
    });
    const bob = makeMember({
      memberId: "b",
      displayName: "Bob",
      files: [{ path: "src/billing.ts", ranges: [{ startLine: 1, endLine: 20 }], untracked: false, unsaved: false }],
    });

    expect(computeWarnings([alice, bob])).toEqual([]);
  });

  it("produces a yellow warning for same file with more than 3 lines gap", () => {
    const alice = makeMember({
      memberId: "a",
      displayName: "Alice",
      files: [{ path: "src/app.ts", ranges: [{ startLine: 10, endLine: 20 }], untracked: false, unsaved: true }],
    });
    const bob = makeMember({
      memberId: "b",
      displayName: "Bob",
      files: [{ path: "src/app.ts", ranges: [{ startLine: 25, endLine: 35 }], untracked: false, unsaved: true }],
    });

    const warnings = computeWarnings([alice, bob]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      level: "yellow",
      type: "same_file",
      path: "src/app.ts",
      memberIds: ["a", "b"],
    });
  });

  it("produces a red warning for overlapping ranges", () => {
    const alice = makeMember({
      memberId: "a",
      displayName: "Alice",
      files: [{ path: "src/app.ts", ranges: [{ startLine: 10, endLine: 25 }], untracked: false, unsaved: true }],
    });
    const bob = makeMember({
      memberId: "b",
      displayName: "Bob",
      files: [{ path: "src/app.ts", ranges: [{ startLine: 20, endLine: 35 }], untracked: false, unsaved: false }],
    });

    const warnings = computeWarnings([alice, bob]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      level: "red",
      type: "overlapping_ranges",
      path: "src/app.ts",
      memberIds: ["a", "b"],
    });
  });

  it("produces a red warning for near ranges with gap of 3 lines or less", () => {
    const alice = makeMember({
      memberId: "a",
      displayName: "Alice",
      files: [{ path: "src/app.ts", ranges: [{ startLine: 10, endLine: 20 }], untracked: false, unsaved: false }],
    });
    // Lines 21, 22, 23 are untouched -> gap is exactly 3 lines.
    const bob = makeMember({
      memberId: "b",
      displayName: "Bob",
      files: [{ path: "src/app.ts", ranges: [{ startLine: 24, endLine: 30 }], untracked: false, unsaved: false }],
    });

    const warnings = computeWarnings([alice, bob]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      level: "red",
      type: "near_ranges",
      path: "src/app.ts",
      memberIds: ["a", "b"],
    });
  });

  it("produces a yellow warning when one side has an untracked file", () => {
    const alice = makeMember({
      memberId: "a",
      displayName: "Alice",
      files: [{ path: "src/new.ts", ranges: [{ startLine: 1, endLine: 50 }], untracked: true, unsaved: true }],
    });
    const bob = makeMember({
      memberId: "b",
      displayName: "Bob",
      files: [{ path: "src/new.ts", ranges: [{ startLine: 1, endLine: 50 }], untracked: false, unsaved: false }],
    });

    const warnings = computeWarnings([alice, bob]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      level: "yellow",
      type: "untracked_file",
      path: "src/new.ts",
    });
  });

  it("produces a yellow warning when one side has no line ranges", () => {
    const alice = makeMember({
      memberId: "a",
      displayName: "Alice",
      files: [{ path: "src/config.ts", ranges: [], untracked: false, unsaved: true }],
    });
    const bob = makeMember({
      memberId: "b",
      displayName: "Bob",
      files: [{ path: "src/config.ts", ranges: [{ startLine: 1, endLine: 5 }], untracked: false, unsaved: false }],
    });

    const warnings = computeWarnings([alice, bob]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      level: "yellow",
      type: "no_ranges",
      path: "src/config.ts",
    });
  });

  it("produces a yellow stale_head warning on same branch with different headSha", () => {
    const alice = makeMember({
      memberId: "a",
      displayName: "Alice",
      branch: "main",
      headSha: "aaaa1111",
    });
    const bob = makeMember({
      memberId: "b",
      displayName: "Bob",
      branch: "main",
      headSha: "bbbb2222",
    });

    const warnings = computeWarnings([alice, bob]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.level).toBe("yellow");
    expect(warnings[0]?.type).toBe("stale_head");
    expect(warnings[0]?.message.toLowerCase()).toContain("older commit");
  });

  it("produces only a yellow branch_mismatch warning and no file warnings for different branches", () => {
    const alice = makeMember({
      memberId: "a",
      displayName: "Alice",
      branch: "main",
      headSha: "aaaa1111",
      files: [{ path: "src/app.ts", ranges: [{ startLine: 1, endLine: 50 }], untracked: false, unsaved: true }],
    });
    const bob = makeMember({
      memberId: "b",
      displayName: "Bob",
      branch: "feat/payments",
      headSha: "bbbb2222",
      files: [{ path: "src/app.ts", ranges: [{ startLine: 1, endLine: 50 }], untracked: false, unsaved: true }],
    });

    const warnings = computeWarnings([alice, bob]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      level: "yellow",
      type: "branch_mismatch",
      path: null,
      memberIds: ["a", "b"],
    });
  });

  it("ignores offline members completely", () => {
    const alice = makeMember({
      memberId: "a",
      displayName: "Alice",
      online: true,
      files: [{ path: "src/app.ts", ranges: [{ startLine: 1, endLine: 20 }], untracked: false, unsaved: true }],
    });
    const bob = makeMember({
      memberId: "b",
      displayName: "Bob",
      online: false,
      branch: "other-branch",
      headSha: "cccc3333",
      files: [{ path: "src/app.ts", ranges: [{ startLine: 1, endLine: 20 }], untracked: false, unsaved: true }],
    });

    expect(computeWarnings([alice, bob])).toEqual([]);
  });

  it("normalizes Windows and POSIX paths when matching files", () => {
    const alice = makeMember({
      memberId: "a",
      displayName: "Alice",
      files: [{ path: ".\\src\\utils\\math.ts", ranges: [{ startLine: 1, endLine: 5 }], untracked: false, unsaved: false }],
    });
    const bob = makeMember({
      memberId: "b",
      displayName: "Bob",
      files: [{ path: "src/utils/math.ts", ranges: [{ startLine: 3, endLine: 8 }], untracked: false, unsaved: false }],
    });

    const warnings = computeWarnings([alice, bob]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.level).toBe("red");
    expect(warnings[0]?.path).toBe("src/utils/math.ts");
  });

  it("merges duplicate file claims from the same member and picks the worst severity", () => {
    const alice = makeMember({
      memberId: "a",
      displayName: "Alice",
      files: [
        { path: "src/app.ts", ranges: [{ startLine: 1, endLine: 5 }], untracked: false, unsaved: false },
        { path: "src/app.ts", ranges: [{ startLine: 100, endLine: 110 }], untracked: false, unsaved: true },
      ],
    });
    const bob = makeMember({
      memberId: "b",
      displayName: "Bob",
      files: [{ path: "src/app.ts", ranges: [{ startLine: 105, endLine: 115 }], untracked: false, unsaved: false }],
    });

    const warnings = computeWarnings([alice, bob]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.level).toBe("red");
    expect(warnings[0]?.type).toBe("overlapping_ranges");
  });
});

describe("protocol validation and privacy rules", () => {
  it("rejects payloads containing forbidden code content fields", () => {
    const result = validatePayload(PresenceUpdatePayloadSchema, {
      activeFile: "src/app.ts",
      intent: "Fixing login",
      files: [
        {
          path: "src/app.ts",
          ranges: [{ startLine: 1, endLine: 5 }],
          untracked: false,
          unsaved: true,
          content: "const secret = 123;",
        },
      ],
      branch: "main",
      headSha: "abcdef12",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.toLowerCase()).toContain("code content");
    }
  });

  it("rejects extra/spoofed memberId fields via strict schemas", () => {
    const result = validatePayload(RoomCreatePayloadSchema, {
      displayName: "Alice",
      repoHash: "repo-1",
      branch: "main",
      headSha: "abcdef12",
      memberId: "spoofed-id",
    });
    expect(result.ok).toBe(false);
  });

  it("enforces protocol size limits", () => {
    const tooManyFiles = Array.from({ length: LIMITS.MAX_FILES_PER_UPDATE + 1 }, (_, i) => ({
      path: `src/file${i}.ts`,
      ranges: [],
      untracked: false,
      unsaved: false,
    }));

    expect(
      validatePayload(PresenceUpdatePayloadSchema, {
        activeFile: null,
        intent: "",
        files: tooManyFiles,
        branch: "main",
        headSha: "abcdef12",
      }).ok,
    ).toBe(false);

    expect(
      validatePayload(RoomJoinPayloadSchema, {
        roomCode: "ABCD2345",
        displayName: "A".repeat(LIMITS.MAX_DISPLAY_NAME_LENGTH + 1),
        repoHash: "repo-1",
        branch: "main",
        headSha: "abcdef12",
      }).ok,
    ).toBe(false);

    expect(
      validatePayload(PresenceUpdatePayloadSchema, {
        activeFile: `src/${"a".repeat(LIMITS.MAX_PATH_LENGTH)}.ts`,
        intent: "",
        files: [],
        branch: "main",
        headSha: "abcdef12",
      }).ok,
    ).toBe(false);

    expect(
      validatePayload(PresenceUpdatePayloadSchema, {
        activeFile: null,
        intent: "x".repeat(LIMITS.MAX_INTENT_LENGTH + 1),
        files: [],
        branch: "main",
        headSha: "abcdef12",
      }).ok,
    ).toBe(false);

    const tooManyRanges = Array.from({ length: LIMITS.MAX_RANGES_PER_FILE + 1 }, (_, i) => ({
      startLine: i + 1,
      endLine: i + 1,
    }));
    expect(
      validatePayload(PresenceUpdatePayloadSchema, {
        activeFile: null,
        intent: "",
        files: [{ path: "src/a.ts", ranges: tooManyRanges, untracked: false, unsaved: false }],
        branch: "main",
        headSha: "abcdef12",
      }).ok,
    ).toBe(false);
  });

  it("rejects deeply nested payloads and path traversal/control chars", () => {
    let deep: Record<string, unknown> = { content: "hidden" };
    for (let i = 0; i < LIMITS.MAX_OBJECT_SCAN_DEPTH + 2; i++) {
      deep = { next: deep };
    }
    const deepResult = validatePayload(PresenceUpdatePayloadSchema, deep);
    expect(deepResult.ok).toBe(false);
    if (!deepResult.ok) {
      expect(deepResult.error.toLowerCase()).toContain("nesting");
    }

    expect(
      validatePayload(PresenceUpdatePayloadSchema, {
        activeFile: "../secret.ts",
        intent: "",
        files: [],
        branch: "main",
        headSha: "abcdef12",
      }).ok,
    ).toBe(false);

    expect(
      validatePayload(PresenceUpdatePayloadSchema, {
        activeFile: "src/foo..bar.ts",
        intent: "Safe filename with double dots",
        files: [],
        branch: "main",
        headSha: "abcdef12",
      }).ok,
    ).toBe(true);

    expect(
      validatePayload(PresenceUpdatePayloadSchema, {
        activeFile: "src/app.ts",
        intent: "line1\nline2",
        files: [],
        branch: "main",
        headSha: "abcdef12",
      }).ok,
    ).toBe(false);
  });

  it("rejects unknown keys, nested content fields, and unsafe numeric ranges under Zod 4", () => {
    // Unknown extra key on top-level and nested objects must fail via z.strictObject.
    expect(
      validatePayload(PresenceUpdatePayloadSchema, {
        activeFile: "src/app.ts",
        intent: "test",
        files: [],
        branch: "main",
        headSha: "abcdef12",
        extraField: true,
      }).ok,
    ).toBe(false);

    expect(
      validatePayload(PresenceUpdatePayloadSchema, {
        activeFile: "src/app.ts",
        intent: "test",
        files: [
          {
            path: "src/app.ts",
            ranges: [{ startLine: 1, endLine: 2, memberId: "spoof" }],
            untracked: false,
            unsaved: false,
          },
        ],
        branch: "main",
        headSha: "abcdef12",
      }).ok,
    ).toBe(false);

    // Nested smuggled code-content field (case/underscore variant) is still blocked.
    const nestedContent = validatePayload(PresenceUpdatePayloadSchema, {
      activeFile: "src/app.ts",
      intent: "test",
      files: [
        {
          path: "src/app.ts",
          ranges: [{ startLine: 1, endLine: 2, source_code: "export const x = 1;" }],
          untracked: false,
          unsaved: false,
        },
      ],
      branch: "main",
      headSha: "abcdef12",
    });
    expect(nestedContent.ok).toBe(false);
    if (!nestedContent.ok) {
      expect(nestedContent.error.toLowerCase()).toContain("code content");
    }

    // Invalid line numbers: zero, negative, fractional, Infinity, NaN, unsafe int.
    for (const badLine of [0, -1, 1.5, Number.POSITIVE_INFINITY, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        validatePayload(PresenceUpdatePayloadSchema, {
          activeFile: "src/app.ts",
          intent: "",
          files: [
            {
              path: "src/app.ts",
              ranges: [{ startLine: badLine, endLine: badLine }],
              untracked: false,
              unsaved: false,
            },
          ],
          branch: "main",
          headSha: "abcdef12",
        }).ok,
      ).toBe(false);
    }

    // endLine < startLine rejected with plain human-readable error.
    const reversed = validatePayload(PresenceUpdatePayloadSchema, {
      activeFile: "src/app.ts",
      intent: "",
      files: [
        {
          path: "src/app.ts",
          ranges: [{ startLine: 10, endLine: 5 }],
          untracked: false,
          unsaved: false,
        },
      ],
      branch: "main",
      headSha: "abcdef12",
    });
    expect(reversed.ok).toBe(false);
    if (!reversed.ok) {
      expect(reversed.error).toContain("endLine must be greater than or equal to startLine");
    }
  });

  it("rejects oversized collections cleanly under Zod 4", () => {
    const oversizedFiles = Array.from({ length: 1_000 }, (_, i) => ({
      path: `src/f${i}.ts`,
      ranges: [],
      untracked: false,
      unsaved: false,
    }));
    const filesRes = validatePayload(PresenceUpdatePayloadSchema, {
      activeFile: null,
      intent: "",
      files: oversizedFiles,
      branch: "main",
      headSha: "abcdef12",
    });
    expect(filesRes.ok).toBe(false);
    if (!filesRes.ok) {
      expect(filesRes.error).toContain(`at most ${LIMITS.MAX_FILES_PER_UPDATE} files`);
    }

    const oversizedRanges = Array.from({ length: 1_000 }, (_, i) => ({
      startLine: i + 1,
      endLine: i + 1,
    }));
    const rangesRes = validatePayload(PresenceUpdatePayloadSchema, {
      activeFile: null,
      intent: "",
      files: [{ path: "src/big.ts", ranges: oversizedRanges, untracked: false, unsaved: false }],
      branch: "main",
      headSha: "abcdef12",
    });
    expect(rangesRes.ok).toBe(false);
    if (!rangesRes.ok) {
      expect(rangesRes.error).toContain(`at most ${LIMITS.MAX_RANGES_PER_FILE} line ranges`);
    }
  });
});
