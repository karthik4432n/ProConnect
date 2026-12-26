import { describe, expect, it } from "vitest";
import type { RoomState, Warning } from "@proconnect/protocol";
import { buildFileClaims, mergeLineRanges, sanitizeActiveFile } from "../core/claims.js";
import { parseDiffHunkHeaders, parseGitStatusPorcelain } from "../core/gitParsers.js";
import {
  isEnvFile,
  isIgnoredPath,
  toRepoRelativePath,
  validateServerUrl,
} from "../core/paths.js";
import { computeRepoHash, normalizeRemoteUrl } from "../core/repoHash.js";
import {
  WarningNotificationThrottle,
  filterWarningsForMember,
  formatStatusBar,
  getWorstWarning,
} from "../core/warnings.js";

describe("git diff -U0 hunk parsing", () => {
  it("parses single hunk, multiple hunks, added file, deleted lines, and binary marker", () => {
    const sampleDiff = [
      "diff --git a/src/single.ts b/src/single.ts",
      "index 1111111..2222222 100644",
      "--- a/src/single.ts",
      "+++ b/src/single.ts",
      "@@ -10,2 +10,4 @@ export function a() {",
      "-const secretOldLine = 1;",
      "+const secretNewLine = 2;",
      "diff --git a/src/multi.ts b/src/multi.ts",
      "--- a/src/multi.ts",
      "+++ b/src/multi.ts",
      "@@ -5 +5 @@",
      "-old",
      "+new",
      "@@ -30,3 +30,0 @@",
      "-deleted1",
      "-deleted2",
      "-deleted3",
      "diff --git a/src/added.ts b/src/added.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/added.ts",
      "@@ -0,0 +1,12 @@",
      "+export const hello = 'world';",
      "diff --git a/src/removed.ts b/src/removed.ts",
      "deleted file mode 100644",
      "--- a/src/removed.ts",
      "+++ /dev/null",
      "@@ -1,8 +0,0 @@",
      "-gone",
      "diff --git a/assets/logo.png b/assets/logo.png",
      "Binary files a/assets/logo.png and b/assets/logo.png differ",
    ].join("\n");

    const parsed = parseDiffHunkHeaders(sampleDiff);

    expect(parsed.get("src/single.ts")).toEqual([{ startLine: 10, endLine: 13 }]);
    expect(parsed.get("src/multi.ts")).toEqual([
      { startLine: 5, endLine: 5 },
      { startLine: 30, endLine: 30 },
    ]);
    expect(parsed.get("src/added.ts")).toEqual([{ startLine: 1, endLine: 12 }]);
    // Deleted file tracked with empty ranges so teammates get a yellow warning.
    expect(parsed.get("src/removed.ts")).toEqual([]);
    // Binary file tracked with empty ranges.
    expect(parsed.get("assets/logo.png")).toEqual([]);
  });

  it("parses git status --porcelain=v1 -b -z including renames, untracked, and detached HEAD", () => {
    const status = [
      "## main...origin/main [ahead 1]",
      " M src/app.ts",
      "R  src/newName.ts",
      "src/oldName.ts",
      "?? src/untracked.ts",
      "",
    ].join("\0");

    expect(parseGitStatusPorcelain(status)).toEqual({
      branch: "main",
      noCommitsYet: false,
      detached: false,
      changedPaths: ["src/app.ts", "src/newName.ts"],
      untrackedPaths: ["src/untracked.ts"],
    });

    const detached = "## HEAD (no branch)\0 M a.ts\0";
    expect(parseGitStatusPorcelain(detached)).toMatchObject({
      branch: null,
      detached: true,
      noCommitsYet: false,
      changedPaths: ["a.ts"],
    });

    const noCommits = "## No commits yet on main\0A  first.ts\0";
    expect(parseGitStatusPorcelain(noCommits)).toMatchObject({
      branch: "main",
      noCommitsYet: true,
      changedPaths: ["first.ts"],
    });
  });
});

describe("path normalization and privacy filtering", () => {
  it("normalizes Windows backslashes, ./ prefixes, and absolute to relative", () => {
    expect(toRepoRelativePath("C:\\Users\\Dev\\repo\\src\\index.ts", "c:\\users\\dev\\repo")).toBe(
      "src/index.ts",
    );
    expect(toRepoRelativePath(".\\src\\\\utils\\math.ts", "C:\\repo")).toBe("src/utils/math.ts");
    expect(toRepoRelativePath("/home/dev/repo/packages/a.ts", "/home/dev/repo/")).toBe(
      "packages/a.ts",
    );
    expect(toRepoRelativePath("/etc/passwd", "/home/dev/repo")).toBeNull();
    expect(toRepoRelativePath("../outside.ts", "/home/dev/repo")).toBeNull();
  });

  it("detects .env* files and ignored directories", () => {
    expect(isEnvFile(".env")).toBe(true);
    expect(isEnvFile(".env.local")).toBe(true);
    expect(isEnvFile("apps/api/.ENV.production")).toBe(true);
    expect(isEnvFile("src/env.ts")).toBe(false);

    expect(isIgnoredPath("node_modules/pkg/index.js")).toBe(true);
    expect(isIgnoredPath("apps/server/dist/index.js")).toBe(true);
    expect(isIgnoredPath(".git/HEAD")).toBe(true);
    expect(isIgnoredPath(".vscode/")).toBe(true);
    expect(isIgnoredPath(".vscode/settings.json")).toBe(true);
    expect(isIgnoredPath("apps/web/.VSCODE/launch.json")).toBe(true);
    expect(isIgnoredPath("coverage/lcov.info")).toBe(true);
    expect(isIgnoredPath(".env.example")).toBe(true);
    expect(isIgnoredPath("src/app.ts")).toBe(false);
  });

  it("validates serverUrl strictly", () => {
    expect(validateServerUrl("http://localhost:3001/")).toEqual({
      ok: true,
      url: "http://localhost:3001",
    });
    expect(validateServerUrl("https://radar.example.com")).toEqual({
      ok: true,
      url: "https://radar.example.com",
    });
    expect(validateServerUrl("ws://localhost:3001").ok).toBe(false);
    expect(validateServerUrl("https://user:pass@radar.example.com").ok).toBe(false);
    expect(validateServerUrl("").ok).toBe(false);
  });
});

describe("repoHash", () => {
  it("produces identical 16-hex hashes for https, ssh, SCP, and credentialed forms", () => {
    const httpsUrl = "https://github.com/Acme/ProConnect.git";
    const sshScp = "git@github.com:acme/proconnect.git";
    const sshScheme = "ssh://git@github.com:22/acme/proconnect";
    const credUrl = "https://user:ghp_secretToken@github.com/acme/proconnect.git/";

    expect(normalizeRemoteUrl(httpsUrl)).toBe("github.com/acme/proconnect");
    const h1 = computeRepoHash(httpsUrl, null);
    const h2 = computeRepoHash(sshScp, null);
    const h3 = computeRepoHash(sshScheme, null);
    const h4 = computeRepoHash(credUrl, null);

    expect(h1).toMatch(/^[0-9a-f]{16}$/);
    expect(h1).toBe(h2);
    expect(h1).toBe(h3);
    expect(h1).toBe(h4);
    expect(normalizeRemoteUrl(credUrl)).not.toContain("ghp_secretToken");
    expect(normalizeRemoteUrl(credUrl)).not.toContain("user");
  });

  it("lowercases paths for GitHub, GitLab, and Bitbucket, but preserves casing for self-hosted hosts", () => {
    // GitHub HTTPS vs SSH with different path casing
    expect(computeRepoHash("https://github.com/Acme/ProConnect.git", null)).toBe(
      computeRepoHash("git@github.com:acme/proconnect.git", null),
    );

    // GitLab casing variants
    expect(computeRepoHash("https://gitlab.com/Team/SubGroup/App.git", null)).toBe(
      computeRepoHash("git@GITLAB.COM:team/subgroup/app.git", null),
    );

    // Bitbucket casing variants
    expect(computeRepoHash("https://bitbucket.org/MyOrg/MyRepo.git", null)).toBe(
      computeRepoHash("ssh://git@bitbucket.org:22/myorg/myrepo", null),
    );

    // Unknown self-hosted host preserves path casing
    const upper = computeRepoHash("https://git.company.internal/Team/Repo.git", null);
    const lower = computeRepoHash("https://git.company.internal/team/repo.git", null);
    expect(normalizeRemoteUrl("https://git.company.internal/Team/Repo.git")).toBe(
      "git.company.internal/Team/Repo",
    );
    expect(upper).not.toBe(lower);
  });

  it("falls back to root commit SHA when no origin remote exists", () => {
    const hash = computeRepoHash(null, "ABCDEF1234567890");
    const hashLower = computeRepoHash("", "abcdef1234567890");
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hash).toBe(hashLower);
    expect(computeRepoHash(null, null)).toBeNull();
  });
});

describe("claim building", () => {
  it("includes dirty unsaved and untracked files while excluding .env* and ignored paths", () => {
    const diffRanges = new Map([
      ["src/app.ts", [{ startLine: 10, endLine: 15 }]],
      [".env", [{ startLine: 1, endLine: 2 }]],
      ["generated/out.js", [{ startLine: 1, endLine: 5 }]],
    ]);
    const dirtyFiles = new Map([
      ["src/app.ts", [{ startLine: 14, endLine: 20 }]],
      ["src/unsaved.ts", [{ startLine: 1, endLine: 3 }]],
      [".env.local", [{ startLine: 1, endLine: 1 }]],
      [".vscode/settings.json", [{ startLine: 1, endLine: 4 }]],
    ]);

    const claims = buildFileClaims({
      activeFile: "src/unsaved.ts",
      changedPaths: ["src/app.ts", ".env", "node_modules/x/index.js", ".vscode/tasks.json"],
      untrackedPaths: ["src/new.ts", "apps/api/.env.dev", ".vscode/"],
      diffRangesByPath: diffRanges,
      dirtyFiles,
      gitIgnoredPaths: new Set(["generated/out.js"]),
    });

    expect(claims).toEqual([
      {
        path: "src/unsaved.ts",
        ranges: [{ startLine: 1, endLine: 3 }],
        untracked: false,
        unsaved: true,
      },
      {
        path: "src/app.ts",
        ranges: [{ startLine: 10, endLine: 20 }],
        untracked: false,
        unsaved: true,
      },
      {
        path: "src/new.ts",
        ranges: [],
        untracked: true,
        unsaved: false,
      },
    ]);

    expect(sanitizeActiveFile(".env")).toBeNull();
    expect(sanitizeActiveFile(".vscode/settings.json")).toBeNull();
    expect(sanitizeActiveFile("generated/out.js", new Set(["generated/out.js"]))).toBeNull();
    expect(sanitizeActiveFile(".\\src\\app.ts")).toBe("src/app.ts");
    expect(
      mergeLineRanges([
        { startLine: 5, endLine: 8 },
        { startLine: 1, endLine: 3 },
        { startLine: 3, endLine: 6 },
      ]),
    ).toEqual([{ startLine: 1, endLine: 8 }]);
  });

  it("never claims .vscode/ paths from git status, diffs, dirty editors, or activeFile", () => {
    const claims = buildFileClaims({
      activeFile: ".vscode/settings.json",
      changedPaths: [".vscode/extensions.json", "src/real.ts"],
      untrackedPaths: [".vscode/", ".vscode/launch.json", "packages/a/.vscode/tasks.json"],
      diffRangesByPath: new Map([[".vscode/settings.json", [{ startLine: 1, endLine: 10 }]]]),
      dirtyFiles: new Map([[".vscode/settings.json", [{ startLine: 2, endLine: 3 }]]]),
    });

    expect(claims).toEqual([
      {
        path: "src/real.ts",
        ranges: [],
        untracked: false,
        unsaved: false,
      },
    ]);
    expect(sanitizeActiveFile(".vscode/")).toBeNull();
    expect(sanitizeActiveFile("apps/extension/.vscode/settings.json")).toBeNull();
  });
});

describe("warning filtering, status bar, and throttling", () => {
  const redMine: Warning = {
    level: "red",
    type: "overlapping_ranges",
    memberIds: ["me", "bob"],
    path: "src/app.ts",
    message: "Overlapping edits in src/app.ts between Alice and Bob.",
  };
  const yellowMine: Warning = {
    level: "yellow",
    type: "stale_head",
    memberIds: ["me", "bob"],
    path: null,
    message: "Different commits on main — someone is on an older commit.",
  };
  const redOthers: Warning = {
    level: "red",
    type: "overlapping_ranges",
    memberIds: ["bob", "carol"],
    path: "src/other.ts",
    message: "Overlapping edits in src/other.ts between Bob and Carol.",
  };

  it("filters only my warnings and selects worst severity", () => {
    const mine = filterWarningsForMember([redMine, yellowMine, redOthers], "me");
    expect(mine).toEqual([redMine, yellowMine]);
    expect(getWorstWarning(mine)).toBe(redMine);
    expect(getWorstWarning([yellowMine])).toBe(yellowMine);
    expect(getWorstWarning([])).toBeNull();
  });

  it("formats green, yellow, and red status bar text with commit slot holder", () => {
    const baseState: RoomState = {
      roomCode: "ABCD2345",
      repoHash: "0123456789abcdef",
      members: [
        {
          memberId: "me",
          displayName: "Alice",
          repoHash: "0123456789abcdef",
          branch: "main",
          headSha: "1111111",
          activeFile: null,
          intent: "",
          files: [],
          lastSeenAt: 1,
          online: true,
        },
        {
          memberId: "bob",
          displayName: "Bob",
          repoHash: "0123456789abcdef",
          branch: "main",
          headSha: "1111111",
          activeFile: null,
          intent: "",
          files: [],
          lastSeenAt: 1,
          online: true,
        },
      ],
      warnings: [],
      commitSlot: { holderMemberId: "bob", queue: [], expiresAt: 1000 },
    };

    const green = formatStatusBar(baseState, "me");
    expect(green.severity).toBe("green");
    expect(green.text).toContain("ABCD2345");
    expect(green.text).toContain("Bob");

    const yellow = formatStatusBar({ ...baseState, warnings: [yellowMine, redOthers] }, "me");
    expect(yellow.severity).toBe("yellow");
    expect(yellow.text).toContain("Stale commit");

    const red = formatStatusBar({ ...baseState, warnings: [redMine, yellowMine] }, "me");
    expect(red.severity).toBe("red");
    expect(red.text).toContain("Overlap: app.ts");
  });

  it("throttles red notifications to once per file+teammate per 60s and never pops yellow or others", () => {
    let clock = 1_000_000;
    const throttle = new WarningNotificationThrottle({ now: () => clock });

    expect(throttle.collectToNotify([redMine, yellowMine, redOthers], "me")).toEqual([redMine]);
    // Within 60s: suppressed.
    clock += 59_000;
    expect(throttle.collectToNotify([redMine], "me")).toEqual([]);
    // After 60s: notifies again.
    clock += 2_000;
    expect(throttle.collectToNotify([redMine], "me")).toEqual([redMine]);
    // Different teammate on same file notifies immediately.
    const redWithCarol: Warning = { ...redMine, memberIds: ["me", "carol"] };
    expect(throttle.collectToNotify([redWithCarol], "me")).toEqual([redWithCarol]);

    throttle.reset();
    expect(throttle.collectToNotify([redMine], "me")).toEqual([redMine]);
  });
});
