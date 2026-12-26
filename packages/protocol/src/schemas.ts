import { z } from "zod";
import {
  FORBIDDEN_CONTENT_FIELDS,
  LIMITS,
  ROOM_CODE_ALPHABET,
} from "./constants.js";

const ROOM_CODE_REGEX = new RegExp(`^[${ROOM_CODE_ALPHABET}]{${LIMITS.ROOM_CODE_LENGTH}}$`);
const SHA_REGEX = /^[0-9a-fA-F]{4,64}$/;
const CONTROL_CHARS_REGEX = /[\x00-\x1f\x7f]/;
const PARENT_TRAVERSAL_REGEX = /(^|\/)\.\.(\/|$)/;

/**
 * Normalizes repository-relative file paths across OSes (Windows/POSIX).
 */
export function normalizePath(rawPath: string): string {
  const normalized = rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^(?:\.\/)+/, "");
  return normalized;
}

function normalizeFieldKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

/**
 * Recursively scans a raw socket payload for any forbidden code-content fields.
 * Returns the offending field name (or a nesting-limit sentinel) if rejected, otherwise null.
 */
export function findForbiddenContentField(
  value: unknown,
  seen = new WeakSet<object>(),
  depth = 0,
): string | null {
  if (value === null || typeof value !== "object") {
    return null;
  }
  if (depth > LIMITS.MAX_OBJECT_SCAN_DEPTH) {
    return "__max_depth_exceeded__";
  }
  if (seen.has(value)) {
    return null;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenContentField(item, seen, depth + 1);
      if (found) return found;
    }
    return null;
  }

  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_CONTENT_FIELDS.has(normalizeFieldKey(key))) {
      return key;
    }
    const found = findForbiddenContentField(nested, seen, depth + 1);
    if (found) return found;
  }

  return null;
}

const FilePathSchema = z
  .string()
  .max(LIMITS.MAX_PATH_LENGTH, {
    error: `File path must be at most ${LIMITS.MAX_PATH_LENGTH} characters.`,
  })
  .refine((val) => !CONTROL_CHARS_REGEX.test(val), {
    error: "File path must not contain control characters.",
  })
  .transform(normalizePath)
  .refine((val) => val.length > 0, {
    error: "File path must not be empty.",
  })
  .refine((val) => val.length <= LIMITS.MAX_PATH_LENGTH, {
    error: `File path must be at most ${LIMITS.MAX_PATH_LENGTH} characters.`,
  })
  .refine((val) => !PARENT_TRAVERSAL_REGEX.test(val), {
    error: "File path must not contain parent directory traversal segments.",
  });

const DisplayNameSchema = z
  .string()
  .max(LIMITS.MAX_DISPLAY_NAME_LENGTH, {
    error: `Display name must be at most ${LIMITS.MAX_DISPLAY_NAME_LENGTH} characters.`,
  })
  .refine((s) => !CONTROL_CHARS_REGEX.test(s), {
    error: "Display name must not contain control characters.",
  })
  .transform((s) => s.trim())
  .refine((s) => s.length > 0, {
    error: "Display name must not be empty.",
  });

const RepoHashSchema = z
  .string()
  .max(LIMITS.MAX_REPO_HASH_LENGTH, {
    error: `repoHash must be at most ${LIMITS.MAX_REPO_HASH_LENGTH} characters.`,
  })
  .refine((s) => !CONTROL_CHARS_REGEX.test(s), {
    error: "repoHash must not contain control characters.",
  })
  .transform((s) => s.trim())
  .refine((s) => s.length > 0, {
    error: "repoHash must not be empty.",
  });

const BranchSchema = z
  .string()
  .max(LIMITS.MAX_BRANCH_LENGTH, {
    error: `branch must be at most ${LIMITS.MAX_BRANCH_LENGTH} characters.`,
  })
  .refine((s) => !CONTROL_CHARS_REGEX.test(s), {
    error: "branch must not contain control characters.",
  })
  .transform((s) => s.trim())
  .refine((s) => s.length > 0, {
    error: "branch must not be empty.",
  });

const HeadShaSchema = z
  .string()
  .max(LIMITS.MAX_HEAD_SHA_LENGTH, {
    error: `headSha must be at most ${LIMITS.MAX_HEAD_SHA_LENGTH} characters.`,
  })
  .transform((s) => s.trim().toLowerCase())
  .refine((s) => SHA_REGEX.test(s), {
    error: "headSha must be a valid hex commit SHA (4-64 characters).",
  });

const RoomCodeSchema = z
  .string()
  .transform((s) => s.trim().toUpperCase())
  .refine((s) => ROOM_CODE_REGEX.test(s), {
    error: `roomCode must be ${LIMITS.ROOM_CODE_LENGTH} unambiguous characters (A-Z, 2-9, excluding 0, 1, I, L, O).`,
  });

const IntentSchema = z
  .string()
  .max(LIMITS.MAX_INTENT_LENGTH, {
    error: `intent must be at most ${LIMITS.MAX_INTENT_LENGTH} characters.`,
  })
  .refine((s) => !CONTROL_CHARS_REGEX.test(s), {
    error: "intent must not contain control characters.",
  })
  .transform((s) => s.trim());

export const LineRangeSchema = z
  .strictObject({
    startLine: z.number().int().min(1, { error: "startLine must be at least 1." }),
    endLine: z.number().int().min(1, { error: "endLine must be at least 1." }),
  })
  .refine((r) => r.endLine >= r.startLine, {
    error: "endLine must be greater than or equal to startLine.",
  });

export const FileClaimSchema = z.strictObject({
  path: FilePathSchema,
  ranges: z.array(LineRangeSchema).max(LIMITS.MAX_RANGES_PER_FILE, {
    error: `A file claim may include at most ${LIMITS.MAX_RANGES_PER_FILE} line ranges.`,
  }),
  untracked: z.boolean(),
  unsaved: z.boolean(),
});

export const MemberSchema = z.strictObject({
  memberId: z.string().min(1),
  displayName: DisplayNameSchema,
  repoHash: RepoHashSchema,
  branch: BranchSchema,
  headSha: HeadShaSchema,
  activeFile: FilePathSchema.nullable(),
  intent: IntentSchema,
  files: z.array(FileClaimSchema).max(LIMITS.MAX_FILES_PER_UPDATE),
  lastSeenAt: z.number().int().nonnegative(),
  online: z.boolean(),
});

export const WarningLevelSchema = z.enum(["green", "yellow", "red"]);

export const WarningTypeSchema = z.enum([
  "branch_mismatch",
  "stale_head",
  "overlapping_ranges",
  "near_ranges",
  "same_file",
  "untracked_file",
  "no_ranges",
]);

export const WarningSchema = z.strictObject({
  level: WarningLevelSchema,
  type: WarningTypeSchema,
  memberIds: z.array(z.string().min(1)),
  path: z.string().nullable(),
  message: z.string().min(1),
});

export const CommitSlotSchema = z.strictObject({
  holderMemberId: z.string().min(1).nullable(),
  queue: z.array(z.string().min(1)),
  expiresAt: z.number().int().nonnegative().nullable(),
});

export const RoomStateSchema = z.strictObject({
  roomCode: RoomCodeSchema,
  repoHash: RepoHashSchema,
  members: z.array(MemberSchema),
  warnings: z.array(WarningSchema),
  commitSlot: CommitSlotSchema,
});

// --- Client-to-Server Payloads ---

export const RoomCreatePayloadSchema = z.strictObject({
  displayName: DisplayNameSchema,
  repoHash: RepoHashSchema,
  branch: BranchSchema,
  headSha: HeadShaSchema,
});

export const RoomJoinPayloadSchema = z.strictObject({
  roomCode: RoomCodeSchema,
  displayName: DisplayNameSchema,
  repoHash: RepoHashSchema,
  branch: BranchSchema,
  headSha: HeadShaSchema,
});

export const RoomObservePayloadSchema = z.strictObject({
  roomCode: RoomCodeSchema,
});

export const PresenceUpdatePayloadSchema = z.strictObject({
  activeFile: FilePathSchema.nullable(),
  intent: IntentSchema,
  files: z.array(FileClaimSchema).max(LIMITS.MAX_FILES_PER_UPDATE, {
    error: `A presence update may include at most ${LIMITS.MAX_FILES_PER_UPDATE} files.`,
  }),
  branch: BranchSchema,
  headSha: HeadShaSchema,
});

export const EmptyPayloadSchema = z.union([
  z.undefined(),
  z.null(),
  z.strictObject({}),
]);

// --- Ack & Error Shapes ---

export const RoomCreateAckSchema = z.strictObject({
  roomCode: RoomCodeSchema,
  memberId: z.string().min(1),
  state: RoomStateSchema,
});

export const RoomJoinAckSchema = z.strictObject({
  memberId: z.string().min(1),
  state: RoomStateSchema,
});

export const RoomObserveAckSchema = z.strictObject({
  state: RoomStateSchema,
});

export const CommitRequestAckSchema = z.strictObject({
  granted: z.boolean(),
  position: z.number().int().nonnegative(),
});

// --- Validation Helper ---

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

/**
 * Validates any client payload: first blocks code content fields explicitly,
 * then enforces strict Zod 4 schema validation and limits.
 */
export function validatePayload<T>(
  schema: z.ZodType<T>,
  raw: unknown,
): ValidationResult<T> {
  const forbiddenField = findForbiddenContentField(raw);
  if (forbiddenField === "__max_depth_exceeded__") {
    return {
      ok: false,
      error: "Payload rejected: object nesting exceeds maximum allowed depth.",
    };
  }
  if (forbiddenField !== null) {
    return {
      ok: false,
      error: `Payload rejected: code content fields are not allowed (found "${forbiddenField}").`,
    };
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (!issue) {
      return { ok: false, error: "Invalid payload." };
    }
    const location = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    return { ok: false, error: `Invalid payload (${location}${issue.message})` };
  }

  return { ok: true, data: parsed.data };
}

// --- Inferred Types ---

export type LineRange = z.infer<typeof LineRangeSchema>;
export type FileClaim = z.infer<typeof FileClaimSchema>;
export type Member = z.infer<typeof MemberSchema>;
export type WarningLevel = z.infer<typeof WarningLevelSchema>;
export type WarningType = z.infer<typeof WarningTypeSchema>;
export type Warning = z.infer<typeof WarningSchema>;
export type CommitSlot = z.infer<typeof CommitSlotSchema>;
export type RoomState = z.infer<typeof RoomStateSchema>;

export type RoomCreatePayload = z.infer<typeof RoomCreatePayloadSchema>;
export type RoomJoinPayload = z.infer<typeof RoomJoinPayloadSchema>;
export type RoomObservePayload = z.infer<typeof RoomObservePayloadSchema>;
export type PresenceUpdatePayload = z.infer<typeof PresenceUpdatePayloadSchema>;

export type RoomCreateAck = z.infer<typeof RoomCreateAckSchema>;
export type RoomJoinAck = z.infer<typeof RoomJoinAckSchema>;
export type RoomObserveAck = z.infer<typeof RoomObserveAckSchema>;
export type CommitRequestAck = z.infer<typeof CommitRequestAckSchema>;
export type ErrorAck = { error: string };
