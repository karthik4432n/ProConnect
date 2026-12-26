import { normalizePath, type LineRange } from "@proconnect/protocol";

export interface ParsedGitStatus {
  branch: string | null;
  noCommitsYet: boolean;
  detached: boolean;
  changedPaths: string[];
  untrackedPaths: string[];
}

/**
 * Parses `git status --porcelain=v1 -b -z` output.
 * Using -z avoids quoting/escaping bugs with spaces or non-ASCII filenames.
 */
export function parseGitStatusPorcelain(output: string): ParsedGitStatus {
  const tokens = output.split("\0");
  let branch: string | null = null;
  let noCommitsYet = false;
  let detached = false;
  const changedPaths: string[] = [];
  const untrackedPaths: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;

    if (token.startsWith("## ")) {
      const header = token.slice(3).trim();
      if (header.startsWith("No commits yet on ")) {
        noCommitsYet = true;
        branch = header.slice("No commits yet on ".length).split("...")[0]?.trim() || null;
      } else if (header.startsWith("Initial commit on ")) {
        noCommitsYet = true;
        branch = header.slice("Initial commit on ".length).split("...")[0]?.trim() || null;
      } else if (header === "HEAD (no branch)" || header.startsWith("HEAD ")) {
        detached = true;
        branch = null;
      } else {
        branch = header.split("...")[0]?.trim() || null;
      }
      continue;
    }

    if (token.length < 4 || token[2] !== " ") {
      continue;
    }

    const indexStatus = token[0]!;
    const worktreeStatus = token[1]!;
    const filePath = normalizePath(token.slice(3));

    if (indexStatus === "?" && worktreeStatus === "?") {
      if (filePath) untrackedPaths.push(filePath);
      continue;
    }

    if (indexStatus === "!" && worktreeStatus === "!") {
      continue;
    }

    if (filePath) {
      changedPaths.push(filePath);
    }

    // Rename ('R') and copy ('C') entries are followed by a NUL-terminated old path token.
    if (indexStatus === "R" || indexStatus === "C" || worktreeStatus === "R" || worktreeStatus === "C") {
      i++;
    }
  }

  return { branch, noCommitsYet, detached, changedPaths, untrackedPaths };
}

const HUNK_HEADER_REGEX = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const BINARY_DIFFER_REGEX = /^Binary files .+ and b\/(.+) differ$/;
const BINARY_DEV_NULL_REGEX = /^Binary files a\/(.+) and \/dev\/null differ$/;

function stripDiffPrefix(raw: string, prefix: "a/" | "b/"): string | null {
  let cleaned = raw.trim();
  if (cleaned === "/dev/null") return null;

  // Handle C-style quoted paths emitted by git when not using -z.
  if (cleaned.startsWith("\"") && cleaned.endsWith("\"") && cleaned.length >= 2) {
    cleaned = unquoteGitPath(cleaned.slice(1, -1));
  }

  // Remove tab-separated metadata (rarely present on diff headers).
  const tabIndex = cleaned.indexOf("\t");
  if (tabIndex !== -1) {
    cleaned = cleaned.slice(0, tabIndex);
  }

  if (cleaned.startsWith(prefix)) {
    cleaned = cleaned.slice(prefix.length);
  }
  const normalized = normalizePath(cleaned);
  return normalized || null;
}

function unquoteGitPath(escaped: string): string {
  return escaped
    .replace(/\\"/g, "\"")
    .replace(/\\\\/g, "\\")
    .replace(/\\t/g, "\t")
    .replace(/\\n/g, "\n");
}

/**
 * Parses `git diff -U0` output for file paths and changed line ranges ONLY.
 * Content lines (`+...`, `-...`, context) are strictly ignored and never stored.
 */
export function parseDiffHunkHeaders(diffOutput: string): Map<string, LineRange[]> {
  const rangesByPath = new Map<string, LineRange[]>();
  const lines = diffOutput.split(/\r?\n/);

  let currentFile: string | null = null;
  let oldFile: string | null = null;
  let isDeletedFile = false;

  const ensureFile = (filePath: string): LineRange[] => {
    let list = rangesByPath.get(filePath);
    if (!list) {
      list = [];
      rangesByPath.set(filePath, list);
    }
    return list;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      currentFile = null;
      oldFile = null;
      isDeletedFile = false;
      continue;
    }

    if (line.startsWith("--- ")) {
      oldFile = stripDiffPrefix(line.slice(4), "a/");
      continue;
    }

    if (line.startsWith("+++ ")) {
      const nextFile = stripDiffPrefix(line.slice(4), "b/");
      if (nextFile) {
        currentFile = nextFile;
        isDeletedFile = false;
        ensureFile(currentFile);
      } else if (oldFile) {
        // Deleted file: track with empty ranges so a teammate editing it gets a yellow warning.
        currentFile = oldFile;
        isDeletedFile = true;
        ensureFile(currentFile);
      } else {
        currentFile = null;
        isDeletedFile = false;
      }
      continue;
    }

    const binaryMatch = BINARY_DIFFER_REGEX.exec(line);
    if (binaryMatch) {
      const filePath = stripDiffPrefix(`b/${binaryMatch[1]!}`, "b/");
      if (filePath) ensureFile(filePath);
      continue;
    }

    const binaryDeletedMatch = BINARY_DEV_NULL_REGEX.exec(line);
    if (binaryDeletedMatch) {
      const filePath = stripDiffPrefix(`a/${binaryDeletedMatch[1]!}`, "a/");
      if (filePath) ensureFile(filePath);
      continue;
    }

    if (line.startsWith("@@ ") && currentFile && !isDeletedFile) {
      const match = HUNK_HEADER_REGEX.exec(line);
      if (!match) continue;

      const rawStart = Number.parseInt(match[1]!, 10);
      const rawCount = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
      if (!Number.isSafeInteger(rawStart) || !Number.isSafeInteger(rawCount)) {
        continue;
      }

      if (rawCount === 0) {
        // Pure deletion hunk: anchor at the deletion line (clamped to >= 1).
        const anchor = Math.max(1, rawStart);
        ensureFile(currentFile).push({ startLine: anchor, endLine: anchor });
      } else {
        const startLine = Math.max(1, rawStart);
        const endLine = startLine + rawCount - 1;
        ensureFile(currentFile).push({ startLine, endLine });
      }
    }

    // All other lines (including +, -, and context code lines) are intentionally ignored.
  }

  return rangesByPath;
}
