export const LIMITS = {
  MAX_FILES_PER_UPDATE: 200,
  MAX_PATH_LENGTH: 300,
  MAX_RANGES_PER_FILE: 100,
  MAX_DISPLAY_NAME_LENGTH: 40,
  MAX_INTENT_LENGTH: 120,
  MAX_BRANCH_LENGTH: 200,
  MAX_HEAD_SHA_LENGTH: 64,
  MAX_REPO_HASH_LENGTH: 128,
  ROOM_CODE_LENGTH: 8,
  MAX_OBJECT_SCAN_DEPTH: 12,
  MAX_HTTP_BUFFER_SIZE_BYTES: 256 * 1024,
} as const;

export const TIMEOUTS = {
  PRESENCE_TIMEOUT_MS: 60_000,
  COMMIT_SLOT_TTL_MS: 5 * 60_000,
  SWEEP_INTERVAL_MS: 5_000,
} as const;

export const CONFLICT_THRESHOLDS = {
  /** Gaps of 3 lines or fewer are treated as red (near/overlapping). */
  NEAR_LINE_GAP: 3,
} as const;

/**
 * 31 unambiguous uppercase alphanumeric characters.
 * Excludes 0, O, 1, I, and L to prevent transcription errors.
 */
export const ROOM_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export const EVENTS = {
  ROOM_CREATE: "room:create",
  ROOM_JOIN: "room:join",
  ROOM_OBSERVE: "room:observe",
  PRESENCE_UPDATE: "presence:update",
  COMMIT_REQUEST: "commit:request",
  COMMIT_RELEASE: "commit:release",
  HEARTBEAT: "heartbeat",
  ROOM_STATE: "room:state",
  ERROR_MESSAGE: "error:message",
} as const;

/**
 * Field names that represent code or file contents and must never be accepted.
 * Compared case-insensitively after stripping underscores and hyphens.
 */
export const FORBIDDEN_CONTENT_FIELDS = new Set([
  "content",
  "contents",
  "filecontent",
  "filecontents",
  "code",
  "source",
  "sourcecode",
  "diff",
  "patch",
  "text",
  "body",
  "raw",
  "buffer",
  "lines",
  "snippet",
  "selectiontext",
  "documenttext",
  "blob",
]);
