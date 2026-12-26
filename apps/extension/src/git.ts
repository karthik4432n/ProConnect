import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { normalizePath, type LineRange } from "@proconnect/protocol";
import { parseDiffHunkHeaders, parseGitStatusPorcelain } from "./core/gitParsers.js";
import { computeRepoHash } from "./core/repoHash.js";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const NO_COMMITS_SHA = "0000000";

export interface GitSnapshot {
  repoRoot: string;
  repoHash: string;
  branch: string;
  headSha: string;
  changedPaths: string[];
  untrackedPaths: string[];
  diffRangesByPath: Map<string, LineRange[]>;
  userName: string | null;
}

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitError";
  }
}

interface ExecErrorLike {
  code?: string | number;
  stderr?: string;
  message?: string;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      encoding: "utf8",
    });
    return stdout;
  } catch (err) {
    const error = err as ExecErrorLike;
    if (error.code === "ENOENT") {
      throw new GitError("Git is not installed or not available on PATH.");
    }
    throw error;
  }
}

async function runGitOptional(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    return await runGit(cwd, args);
  } catch (err) {
    if (err instanceof GitError) {
      throw err;
    }
    return null;
  }
}

/**
 * Resolves the top-level Git repository root for a workspace folder.
 * Throws GitError with a plain message if git is missing or folder is not a repo.
 */
export async function getRepoRoot(folderPath: string): Promise<string> {
  try {
    const output = await runGit(folderPath, ["rev-parse", "--show-toplevel"]);
    const root = output.trim();
    if (!root) {
      throw new GitError("This folder is not a Git repository.");
    }
    return root;
  } catch (err) {
    if (err instanceof GitError) {
      throw err;
    }
    throw new GitError("This folder is not a Git repository.");
  }
}

export async function getGitUserName(repoRoot: string): Promise<string | null> {
  const out = await runGitOptional(repoRoot, ["config", "--get", "user.name"]);
  const trimmed = out?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Computes repoHash from normalized origin URL, or root commit SHA if no origin exists.
 * The origin URL is never returned or logged.
 */
export async function getRepoHash(repoRoot: string): Promise<string> {
  const originUrl = await runGitOptional(repoRoot, ["remote", "get-url", "origin"]);
  let rootCommit: string | null = null;
  if (!originUrl?.trim()) {
    const revOut = await runGitOptional(repoRoot, ["rev-list", "--max-parents=0", "HEAD"]);
    rootCommit = revOut?.split(/\r?\n/)[0]?.trim() || null;
  }

  const hash = computeRepoHash(originUrl, rootCommit);
  if (!hash) {
    throw new GitError(
      "Repository has no origin remote and no commits yet. Add a remote or make an initial commit first.",
    );
  }
  return hash;
}

/**
 * Uses `git check-ignore --stdin -z` to filter out git-ignored paths safely
 * without shell interpolation or CLI argument length limits.
 */
export async function findGitIgnoredPaths(
  repoRoot: string,
  relativePaths: readonly string[],
): Promise<Set<string>> {
  const ignored = new Set<string>();
  const unique = Array.from(new Set(relativePaths.map(normalizePath).filter(Boolean)));
  if (unique.length === 0) {
    return ignored;
  }

  return new Promise<Set<string>>((resolve) => {
    const child = spawn("git", ["check-ignore", "--stdin", "-z"], {
      cwd: repoRoot,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });

    const timer = setTimeout(() => {
      child.kill();
      resolve(ignored);
    }, GIT_TIMEOUT_MS);

    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(ignored);
    });
    child.on("close", () => {
      clearTimeout(timer);
      for (const token of stdout.split("\0")) {
        const normalized = normalizePath(token);
        if (normalized) ignored.add(normalized);
      }
      resolve(ignored);
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if git exits early.
    });
    child.stdin.end(`${unique.join("\0")}\0`, "utf8");
  });
}

function mergeDiffMaps(
  target: Map<string, LineRange[]>,
  source: Map<string, LineRange[]>,
): void {
  for (const [path, ranges] of source) {
    const existing = target.get(path);
    if (!existing) {
      target.set(path, [...ranges]);
    } else {
      existing.push(...ranges);
    }
  }
}

/**
 * Collects metadata-only Git state (branch, HEAD SHA, changed/untracked paths,
 * and changed line ranges from `git diff -U0` hunk headers). Never stores code content.
 */
export async function readGitSnapshot(folderPath: string): Promise<GitSnapshot> {
  const repoRoot = await getRepoRoot(folderPath);
  const statusOut = await runGit(repoRoot, ["status", "--porcelain=v1", "-b", "-z"]);
  const status = parseGitStatusPorcelain(statusOut);

  let headSha = NO_COMMITS_SHA;
  if (!status.noCommitsYet) {
    const shaOut = await runGitOptional(repoRoot, ["rev-parse", "--short=12", "HEAD"]);
    if (shaOut?.trim()) {
      headSha = shaOut.trim().toLowerCase();
    }
  }

  let branch = status.branch;
  if (!branch) {
    branch = status.detached
      ? `detached-${headSha.slice(0, 7)}`
      : "HEAD";
  }

  const diffRangesByPath = new Map<string, LineRange[]>();
  if (status.noCommitsYet) {
    const stagedDiff = await runGitOptional(repoRoot, [
      "diff",
      "-U0",
      "--no-color",
      "--no-ext-diff",
      "--cached",
    ]);
    if (stagedDiff) {
      mergeDiffMaps(diffRangesByPath, parseDiffHunkHeaders(stagedDiff));
    }
    const unstagedDiff = await runGitOptional(repoRoot, [
      "diff",
      "-U0",
      "--no-color",
      "--no-ext-diff",
    ]);
    if (unstagedDiff) {
      mergeDiffMaps(diffRangesByPath, parseDiffHunkHeaders(unstagedDiff));
    }
  } else {
    const diffOut = await runGitOptional(repoRoot, [
      "diff",
      "-U0",
      "--no-color",
      "--no-ext-diff",
      "HEAD",
    ]);
    if (diffOut) {
      mergeDiffMaps(diffRangesByPath, parseDiffHunkHeaders(diffOut));
    }
  }

  const [repoHash, userName] = await Promise.all([
    getRepoHash(repoRoot),
    getGitUserName(repoRoot),
  ]);

  return {
    repoRoot,
    repoHash,
    branch,
    headSha,
    changedPaths: status.changedPaths,
    untrackedPaths: status.untrackedPaths,
    diffRangesByPath,
    userName,
  };
}
