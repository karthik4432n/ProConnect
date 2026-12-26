import { randomUUID } from "node:crypto";
import type { Server, Socket } from "socket.io";
import {
  EVENTS,
  EmptyPayloadSchema,
  PresenceUpdatePayloadSchema,
  RoomCreatePayloadSchema,
  RoomJoinPayloadSchema,
  RoomObservePayloadSchema,
  computeWarnings,
  validatePayload,
  type CommitRequestAck,
  type ErrorAck,
  type Member,
  type RoomCreateAck,
  type RoomJoinAck,
  type RoomObserveAck,
  type RoomState,
} from "@proconnect/protocol";
import {
  SlidingWindowRateLimiter,
  normalizeClientIp,
} from "./rateLimiter.js";
import { generateRoomCode } from "./roomCode.js";
import type { RoomStore } from "./store.js";

export interface SocketData {
  roomCode?: string;
  memberId?: string;
  observingRoom?: string;
}

export type ProConnectSocket = Socket<
  Record<string, (...args: any[]) => void>,
  Record<string, (...args: any[]) => void>,
  Record<string, (...args: any[]) => void>,
  SocketData
>;

export interface HandlerContext {
  io: Server;
  store: RoomStore;
  rateLimiter: SlidingWindowRateLimiter;
  createRateLimiter: SlidingWindowRateLimiter;
  joinRateLimiter: SlidingWindowRateLimiter;
  joinFailureCost: number;
  presenceTimeoutMs: number;
  commitSlotTtlMs: number;
  roomTtlMs: number;
  now: () => number;
  /** Tracks which socket currently owns a given memberId so stale disconnects cannot clobber a reconnect. */
  activeSocketByMember: Map<string, string>;
  /** Tracks read-only observer socket IDs per room so eviction can notify and detach them cleanly. */
  observersByRoom: Map<string, Set<string>>;
  /** Tracks last room activity timestamp (ms) for empty-room TTL eviction. */
  roomLastActivity: Map<string, number>;
  /** Serializes async operations per room to avoid race conditions across awaits. */
  roomLocks: Map<string, Promise<void>>;
}

function sendError(
  socket: ProConnectSocket,
  message: string,
  ack?: unknown,
): void {
  socket.emit(EVENTS.ERROR_MESSAGE, message);
  if (typeof ack === "function") {
    const errorAck: ErrorAck = { error: message };
    ack(errorAck);
  }
}

function broadcastRoomState(io: Server, state: RoomState): void {
  io.to(state.roomCode).emit(EVENTS.ROOM_STATE, state);
}

function withRoomLock<T>(
  ctx: HandlerContext,
  roomCode: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = ctx.roomLocks.get(roomCode) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  ctx.roomLocks.set(roomCode, chained);

  return prev.then(fn).finally(() => {
    release();
    if (ctx.roomLocks.get(roomCode) === chained) {
      ctx.roomLocks.delete(roomCode);
    }
  });
}

/**
 * Acquires locks on multiple rooms in deterministic lexicographical order
 * to avoid AB-BA deadlocks when switching rooms atomically.
 */
function withRoomLocks<T>(
  ctx: HandlerContext,
  roomCodes: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  const uniqueSorted = Array.from(new Set(roomCodes)).sort();
  if (uniqueSorted.length === 0) {
    return fn();
  }
  const [first, ...rest] = uniqueSorted;
  return withRoomLock(ctx, first!, () => withRoomLocks(ctx, rest, fn));
}

function advanceCommitSlot(
  state: RoomState,
  nowMs: number,
  commitSlotTtlMs: number,
): boolean {
  const onlineIds = new Set(
    state.members.filter((m) => m.online).map((m) => m.memberId),
  );

  // Drop offline members from the queue.
  const filteredQueue = state.commitSlot.queue.filter((id) => onlineIds.has(id));
  const nextHolderId = filteredQueue.shift() ?? null;
  const nextExpiresAt = nextHolderId !== null ? nowMs + commitSlotTtlMs : null;

  const changed =
    state.commitSlot.holderMemberId !== nextHolderId ||
    state.commitSlot.expiresAt !== nextExpiresAt ||
    state.commitSlot.queue.length !== filteredQueue.length ||
    state.commitSlot.queue.some((id, i) => id !== filteredQueue[i]);

  state.commitSlot.holderMemberId = nextHolderId;
  state.commitSlot.queue = filteredQueue;
  state.commitSlot.expiresAt = nextExpiresAt;
  return changed;
}

function removeMemberFromCommitSlot(
  state: RoomState,
  memberId: string,
  nowMs: number,
  commitSlotTtlMs: number,
): boolean {
  if (state.commitSlot.holderMemberId === memberId) {
    return advanceCommitSlot(state, nowMs, commitSlotTtlMs);
  }
  const index = state.commitSlot.queue.indexOf(memberId);
  if (index !== -1) {
    state.commitSlot.queue.splice(index, 1);
    return true;
  }
  return false;
}

async function generateUniqueRoomCode(store: RoomStore): Promise<string> {
  for (let attempt = 0; attempt < 16; attempt++) {
    const code = generateRoomCode();
    const existing = await store.getRoom(code);
    if (!existing) return code;
  }
  throw new Error("Could not generate a unique room code.");
}

async function detachSocketFromCurrentRoom(
  ctx: HandlerContext,
  socket: ProConnectSocket,
): Promise<void> {
  const roomCode = socket.data.roomCode;
  const memberId = socket.data.memberId;
  if (!roomCode || !memberId) return;

  socket.data.roomCode = undefined;
  socket.data.memberId = undefined;
  await socket.leave(roomCode);

  await withRoomLock(ctx, roomCode, async () => {
    // If the member already reconnected on a newer socket, do not mark them offline.
    if (ctx.activeSocketByMember.get(memberId) !== socket.id) {
      return;
    }
    ctx.activeSocketByMember.delete(memberId);

    const state = await ctx.store.getRoom(roomCode);
    if (!state) return;

    const member = state.members.find((m) => m.memberId === memberId);
    if (!member) return;

    const nowMs = ctx.now();
    member.online = false;
    member.files = [];
    member.activeFile = null;
    member.intent = "";

    removeMemberFromCommitSlot(state, memberId, nowMs, ctx.commitSlotTtlMs);
    state.warnings = computeWarnings(state.members);
    await ctx.store.saveRoom(state);
    broadcastRoomState(ctx.io, state);
  });
}

function disconnectPreviousMemberSocket(
  ctx: HandlerContext,
  memberId: string,
  newSocketId: string,
): void {
  const previousSocketId = ctx.activeSocketByMember.get(memberId);
  if (previousSocketId && previousSocketId !== newSocketId) {
    const previousSocket = ctx.io.sockets.sockets.get(previousSocketId);
    if (previousSocket) {
      const data = previousSocket.data as SocketData;
      const oldRoom = data.roomCode;
      data.roomCode = undefined;
      data.memberId = undefined;
      if (oldRoom) {
        void previousSocket.leave(oldRoom);
      }
      previousSocket.disconnect(true);
    }
  }
  ctx.activeSocketByMember.set(memberId, newSocketId);
}

async function detachObserver(
  ctx: HandlerContext,
  socket: ProConnectSocket,
): Promise<void> {
  const roomCode = socket.data.observingRoom;
  if (!roomCode) return;

  socket.data.observingRoom = undefined;
  const observers = ctx.observersByRoom.get(roomCode);
  if (observers) {
    observers.delete(socket.id);
    if (observers.size === 0) {
      ctx.observersByRoom.delete(roomCode);
    }
  }
  await socket.leave(roomCode);
}

function resolveSession(
  socket: ProConnectSocket,
  ack?: unknown,
): { roomCode: string; memberId: string } | null {
  if (socket.data.observingRoom && !socket.data.memberId) {
    sendError(
      socket,
      "Observers have read-only access and cannot perform this action.",
      ack,
    );
    return null;
  }
  const roomCode = socket.data.roomCode;
  const memberId = socket.data.memberId;
  if (!roomCode || !memberId) {
    sendError(socket, "You must create or join a room first.", ack);
    return null;
  }
  return { roomCode, memberId };
}

/**
 * Ensures a socket still owns the member session it claims (prevents a displaced
 * or timed-out socket from clobbering a newer connection, and re-binds ownership
 * if the socket survived an idle presence sweep without another client replacing it).
 */
function ensureActiveSocketBinding(
  ctx: HandlerContext,
  socket: ProConnectSocket,
  memberId: string,
  ack?: unknown,
): boolean {
  const boundSocketId = ctx.activeSocketByMember.get(memberId);
  if (boundSocketId && boundSocketId !== socket.id) {
    socket.data.roomCode = undefined;
    socket.data.memberId = undefined;
    sendError(socket, "Session replaced by a newer connection.", ack);
    return false;
  }
  if (!boundSocketId) {
    ctx.activeSocketByMember.set(memberId, socket.id);
  }
  return true;
}

function socketRateKey(socketId: string): string {
  return `sock:${socketId}`;
}

function ipRateKey(socket: ProConnectSocket): string {
  return `ip:${normalizeClientIp(socket.handshake.address)}`;
}

function touchRoomActivity(ctx: HandlerContext, roomCode: string, nowMs: number): void {
  ctx.roomLastActivity.set(roomCode, nowMs);
}

export function registerSocketHandlers(
  ctx: HandlerContext,
  socket: ProConnectSocket,
): void {
  socket.on(EVENTS.ROOM_CREATE, async (rawPayload: unknown, ack?: unknown) => {
    try {
      const nowMs = ctx.now();
      const sKey = socketRateKey(socket.id);
      const iKey = ipRateKey(socket);
      if (!ctx.createRateLimiter.allowBoth(sKey, iKey, nowMs, 1)) {
        sendError(
          socket,
          "Rate limit exceeded: too many room create attempts. Please wait and try again.",
          ack,
        );
        return;
      }

      const validated = validatePayload(RoomCreatePayloadSchema, rawPayload);
      if (!validated.ok) {
        sendError(socket, validated.error, ack);
        return;
      }

      if (socket.data.observingRoom) {
        await detachObserver(ctx, socket);
      }
      if (socket.data.roomCode) {
        await detachSocketFromCurrentRoom(ctx, socket);
      }

      const roomCode = await generateUniqueRoomCode(ctx.store);
      const memberId = randomUUID();

      const member: Member = {
        memberId,
        displayName: validated.data.displayName,
        repoHash: validated.data.repoHash,
        branch: validated.data.branch,
        headSha: validated.data.headSha,
        activeFile: null,
        intent: "",
        files: [],
        lastSeenAt: nowMs,
        online: true,
      };

      const state: RoomState = {
        roomCode,
        repoHash: validated.data.repoHash,
        members: [member],
        warnings: [],
        commitSlot: {
          holderMemberId: null,
          queue: [],
          expiresAt: null,
        },
      };

      await withRoomLock(ctx, roomCode, async () => {
        await ctx.store.saveRoom(state);
        touchRoomActivity(ctx, roomCode, nowMs);
        ctx.activeSocketByMember.set(memberId, socket.id);
        socket.data.roomCode = roomCode;
        socket.data.memberId = memberId;
        await socket.join(roomCode);
        broadcastRoomState(ctx.io, state);
      });

      if (typeof ack === "function") {
        const response: RoomCreateAck = { roomCode, memberId, state };
        ack(response);
      }
    } catch {
      sendError(socket, "Failed to create room.", ack);
    }
  });

  socket.on(EVENTS.ROOM_JOIN, async (rawPayload: unknown, ack?: unknown) => {
    const attemptNowMs = ctx.now();
    const sKey = socketRateKey(socket.id);
    const iKey = ipRateKey(socket);
    if (!ctx.joinRateLimiter.allowBoth(sKey, iKey, attemptNowMs, 1)) {
      sendError(
        socket,
        "Rate limit exceeded: too many room join attempts. Please wait and try again.",
        ack,
      );
      return;
    }

    let joinSucceeded = false;
    try {
      const validated = validatePayload(RoomJoinPayloadSchema, rawPayload);
      if (!validated.ok) {
        sendError(socket, validated.error, ack);
        return;
      }

      const { roomCode, displayName, repoHash, branch, headSha } = validated.data;
      const previousRoomCode = socket.data.roomCode;
      const lockCodes =
        previousRoomCode && previousRoomCode !== roomCode
          ? [previousRoomCode, roomCode]
          : [roomCode];

      await withRoomLocks(ctx, lockCodes, async () => {
        const state = await ctx.store.getRoom(roomCode);
        if (!state) {
          sendError(socket, `Room "${roomCode}" was not found.`, ack);
          return;
        }

        if (state.repoHash !== repoHash) {
          sendError(
            socket,
            "Cannot join room: your repository does not match this room's repoHash.",
            ack,
          );
          return;
        }

        const currentPrevRoom = socket.data.roomCode;
        const currentPrevMemberId = socket.data.memberId;
        if (currentPrevRoom && currentPrevRoom !== roomCode && !lockCodes.includes(currentPrevRoom)) {
          sendError(socket, "Room switch conflicted with another request. Please retry.", ack);
          return;
        }

        const nowMs = ctx.now();

        // Only detach from the previous room once the target room is verified joinable.
        if (currentPrevRoom && currentPrevRoom !== roomCode && currentPrevMemberId) {
          if (ctx.activeSocketByMember.get(currentPrevMemberId) === socket.id) {
            ctx.activeSocketByMember.delete(currentPrevMemberId);
            const oldState = await ctx.store.getRoom(currentPrevRoom);
            if (oldState) {
              const oldMember = oldState.members.find(
                (m) => m.memberId === currentPrevMemberId,
              );
              if (oldMember) {
                oldMember.online = false;
                oldMember.files = [];
                oldMember.activeFile = null;
                oldMember.intent = "";
                removeMemberFromCommitSlot(
                  oldState,
                  currentPrevMemberId,
                  nowMs,
                  ctx.commitSlotTtlMs,
                );
                oldState.warnings = computeWarnings(oldState.members);
                await ctx.store.saveRoom(oldState);
                broadcastRoomState(ctx.io, oldState);
              }
            }
          }
          socket.data.roomCode = undefined;
          socket.data.memberId = undefined;
          await socket.leave(currentPrevRoom);
        }

        const normalizedName = displayName.toLowerCase();
        const existingMember = state.members.find(
          (m) => m.displayName.toLowerCase() === normalizedName,
        );

        let memberId: string;
        if (existingMember) {
          // If this socket was previously bound to a *different* member in the same room, detach that one first.
          if (socket.data.memberId && socket.data.memberId !== existingMember.memberId) {
            const oldMemberId = socket.data.memberId;
            if (ctx.activeSocketByMember.get(oldMemberId) === socket.id) {
              ctx.activeSocketByMember.delete(oldMemberId);
              const oldMember = state.members.find((m) => m.memberId === oldMemberId);
              if (oldMember) {
                oldMember.online = false;
                oldMember.files = [];
                oldMember.activeFile = null;
                oldMember.intent = "";
                removeMemberFromCommitSlot(state, oldMemberId, nowMs, ctx.commitSlotTtlMs);
              }
            }
          }

          memberId = existingMember.memberId;
          existingMember.displayName = displayName;
          existingMember.branch = branch;
          existingMember.headSha = headSha;
          existingMember.online = true;
          existingMember.lastSeenAt = nowMs;
          existingMember.files = [];
          existingMember.activeFile = null;
          existingMember.intent = "";

          disconnectPreviousMemberSocket(ctx, memberId, socket.id);
        } else {
          // If this socket was bound to another member in the same room, mark the old one offline.
          if (socket.data.memberId) {
            const oldMemberId = socket.data.memberId;
            if (ctx.activeSocketByMember.get(oldMemberId) === socket.id) {
              ctx.activeSocketByMember.delete(oldMemberId);
              const oldMember = state.members.find((m) => m.memberId === oldMemberId);
              if (oldMember) {
                oldMember.online = false;
                oldMember.files = [];
                oldMember.activeFile = null;
                oldMember.intent = "";
                removeMemberFromCommitSlot(state, oldMemberId, nowMs, ctx.commitSlotTtlMs);
              }
            }
          }

          memberId = randomUUID();
          const newMember: Member = {
            memberId,
            displayName,
            repoHash,
            branch,
            headSha,
            activeFile: null,
            intent: "",
            files: [],
            lastSeenAt: nowMs,
            online: true,
          };
          state.members.push(newMember);
          ctx.activeSocketByMember.set(memberId, socket.id);
        }

        // If the socket was previously observing a room, cleanly detach observer status.
        if (socket.data.observingRoom) {
          await detachObserver(ctx, socket);
        }

        state.warnings = computeWarnings(state.members);
        await ctx.store.saveRoom(state);
        touchRoomActivity(ctx, roomCode, nowMs);

        socket.data.roomCode = roomCode;
        socket.data.memberId = memberId;
        await socket.join(roomCode);

        broadcastRoomState(ctx.io, state);
        joinSucceeded = true;

        if (typeof ack === "function") {
          const response: RoomJoinAck = { memberId, state };
          ack(response);
        }
      });
    } catch {
      sendError(socket, "Failed to join room.", ack);
    } finally {
      if (!joinSucceeded && ctx.joinFailureCost > 1) {
        const extraPenalty = ctx.joinFailureCost - 1;
        ctx.joinRateLimiter.record(sKey, attemptNowMs, extraPenalty);
        ctx.joinRateLimiter.record(iKey, attemptNowMs, extraPenalty);
      }
    }
  });

  socket.on(EVENTS.ROOM_OBSERVE, async (rawPayload: unknown, ack?: unknown) => {
    const attemptNowMs = ctx.now();
    const sKey = socketRateKey(socket.id);
    const iKey = ipRateKey(socket);
    if (!ctx.joinRateLimiter.allowBoth(sKey, iKey, attemptNowMs, 1)) {
      sendError(
        socket,
        "Rate limit exceeded: too many room observe attempts. Please wait and try again.",
        ack,
      );
      return;
    }

    let observeSucceeded = false;
    try {
      if (socket.data.roomCode || socket.data.memberId) {
        sendError(
          socket,
          "Members cannot observe a room. Leave your current room first.",
          ack,
        );
        return;
      }

      const validated = validatePayload(RoomObservePayloadSchema, rawPayload);
      if (!validated.ok) {
        sendError(socket, validated.error, ack);
        return;
      }

      const { roomCode } = validated.data;
      await withRoomLock(ctx, roomCode, async () => {
        const state = await ctx.store.getRoom(roomCode);
        if (!state) {
          sendError(socket, `Room "${roomCode}" was not found.`, ack);
          return;
        }

        // Re-check membership in case a concurrent event joined while awaiting the lock.
        if (socket.data.roomCode || socket.data.memberId) {
          sendError(
            socket,
            "Members cannot observe a room. Leave your current room first.",
            ack,
          );
          return;
        }

        if (socket.data.observingRoom && socket.data.observingRoom !== roomCode) {
          await detachObserver(ctx, socket);
        }

        let observers = ctx.observersByRoom.get(roomCode);
        if (!observers) {
          observers = new Set();
          ctx.observersByRoom.set(roomCode, observers);
        }
        observers.add(socket.id);
        socket.data.observingRoom = roomCode;
        await socket.join(roomCode);

        observeSucceeded = true;
        if (typeof ack === "function") {
          const response: RoomObserveAck = { state };
          ack(response);
        }
      });
    } catch {
      sendError(socket, "Failed to observe room.", ack);
    } finally {
      if (!observeSucceeded && ctx.joinFailureCost > 1) {
        const extraPenalty = ctx.joinFailureCost - 1;
        ctx.joinRateLimiter.record(sKey, attemptNowMs, extraPenalty);
        ctx.joinRateLimiter.record(iKey, attemptNowMs, extraPenalty);
      }
    }
  });

  socket.on(EVENTS.PRESENCE_UPDATE, async (rawPayload: unknown, ack?: unknown) => {
    try {
      const nowMs = ctx.now();
      if (!ctx.rateLimiter.allow(socket.id, nowMs)) {
        sendError(
          socket,
          "Rate limit exceeded: too many presence updates. Please slow down.",
          ack,
        );
        return;
      }

      const session = resolveSession(socket, ack);
      if (!session) return;

      const validated = validatePayload(PresenceUpdatePayloadSchema, rawPayload);
      if (!validated.ok) {
        sendError(socket, validated.error, ack);
        return;
      }

      await withRoomLock(ctx, session.roomCode, async () => {
        const state = await ctx.store.getRoom(session.roomCode);
        if (!state) {
          sendError(socket, "Room no longer exists.", ack);
          return;
        }

        const member = state.members.find((m) => m.memberId === session.memberId);
        if (!member) {
          sendError(socket, "Member session not found in room.", ack);
          return;
        }
        if (!ensureActiveSocketBinding(ctx, socket, session.memberId, ack)) {
          return;
        }

        member.activeFile = validated.data.activeFile;
        member.intent = validated.data.intent;
        member.files = validated.data.files;
        member.branch = validated.data.branch;
        member.headSha = validated.data.headSha;
        member.lastSeenAt = nowMs;
        member.online = true;

        state.warnings = computeWarnings(state.members);
        await ctx.store.saveRoom(state);
        touchRoomActivity(ctx, session.roomCode, nowMs);
        broadcastRoomState(ctx.io, state);
      });
    } catch {
      sendError(socket, "Failed to process presence update.", ack);
    }
  });

  socket.on(EVENTS.COMMIT_REQUEST, async (rawPayloadOrAck?: unknown, maybeAck?: unknown) => {
    const ack = typeof rawPayloadOrAck === "function" ? rawPayloadOrAck : maybeAck;
    const rawPayload = typeof rawPayloadOrAck === "function" ? undefined : rawPayloadOrAck;

    try {
      const validated = validatePayload(EmptyPayloadSchema, rawPayload);
      if (!validated.ok) {
        sendError(socket, validated.error, ack);
        return;
      }

      const session = resolveSession(socket, ack);
      if (!session) return;

      await withRoomLock(ctx, session.roomCode, async () => {
        const state = await ctx.store.getRoom(session.roomCode);
        if (!state) {
          sendError(socket, "Room no longer exists.", ack);
          return;
        }

        const member = state.members.find((m) => m.memberId === session.memberId);
        if (!member) {
          sendError(socket, "Member session not found in room.", ack);
          return;
        }
        if (!ensureActiveSocketBinding(ctx, socket, session.memberId, ack)) {
          return;
        }

        const nowMs = ctx.now();
        const wasOffline = !member.online;
        member.lastSeenAt = nowMs;
        member.online = true;

        // If current slot expired, advance before evaluating request.
        let changed = wasOffline;
        if (
          state.commitSlot.holderMemberId !== null &&
          state.commitSlot.expiresAt !== null &&
          nowMs >= state.commitSlot.expiresAt
        ) {
          if (advanceCommitSlot(state, nowMs, ctx.commitSlotTtlMs)) {
            changed = true;
          }
        }

        let response: CommitRequestAck;
        if (state.commitSlot.holderMemberId === session.memberId) {
          response = { granted: true, position: 0 };
        } else if (state.commitSlot.holderMemberId === null) {
          state.commitSlot.holderMemberId = session.memberId;
          state.commitSlot.expiresAt = nowMs + ctx.commitSlotTtlMs;
          response = { granted: true, position: 0 };
          changed = true;
        } else {
          const existingIndex = state.commitSlot.queue.indexOf(session.memberId);
          if (existingIndex !== -1) {
            response = { granted: false, position: existingIndex + 1 };
          } else {
            state.commitSlot.queue.push(session.memberId);
            response = { granted: false, position: state.commitSlot.queue.length };
            changed = true;
          }
        }

        if (wasOffline) {
          state.warnings = computeWarnings(state.members);
        }
        await ctx.store.saveRoom(state);
        touchRoomActivity(ctx, session.roomCode, nowMs);
        if (changed) {
          broadcastRoomState(ctx.io, state);
        }

        if (typeof ack === "function") {
          ack(response);
        }
      });
    } catch {
      sendError(socket, "Failed to request commit slot.", ack);
    }
  });

  socket.on(EVENTS.COMMIT_RELEASE, async (rawPayloadOrAck?: unknown, maybeAck?: unknown) => {
    const ack = typeof rawPayloadOrAck === "function" ? rawPayloadOrAck : maybeAck;
    const rawPayload = typeof rawPayloadOrAck === "function" ? undefined : rawPayloadOrAck;

    try {
      const validated = validatePayload(EmptyPayloadSchema, rawPayload);
      if (!validated.ok) {
        sendError(socket, validated.error, ack);
        return;
      }

      const session = resolveSession(socket, ack);
      if (!session) return;

      await withRoomLock(ctx, session.roomCode, async () => {
        const state = await ctx.store.getRoom(session.roomCode);
        if (!state) {
          sendError(socket, "Room no longer exists.", ack);
          return;
        }
        if (!ensureActiveSocketBinding(ctx, socket, session.memberId, ack)) {
          return;
        }

        const nowMs = ctx.now();
        touchRoomActivity(ctx, session.roomCode, nowMs);
        const changed = removeMemberFromCommitSlot(
          state,
          session.memberId,
          nowMs,
          ctx.commitSlotTtlMs,
        );
        if (changed) {
          await ctx.store.saveRoom(state);
          broadcastRoomState(ctx.io, state);
        }
      });
    } catch {
      sendError(socket, "Failed to release commit slot.", ack);
    }
  });

  socket.on(EVENTS.HEARTBEAT, async (rawPayloadOrAck?: unknown, maybeAck?: unknown) => {
    const ack = typeof rawPayloadOrAck === "function" ? rawPayloadOrAck : maybeAck;
    const rawPayload = typeof rawPayloadOrAck === "function" ? undefined : rawPayloadOrAck;

    try {
      const validated = validatePayload(EmptyPayloadSchema, rawPayload);
      if (!validated.ok) {
        sendError(socket, validated.error, ack);
        return;
      }

      const session = resolveSession(socket, ack);
      if (!session) return;

      await withRoomLock(ctx, session.roomCode, async () => {
        const state = await ctx.store.getRoom(session.roomCode);
        if (!state) return;

        const member = state.members.find((m) => m.memberId === session.memberId);
        if (!member) return;
        if (!ensureActiveSocketBinding(ctx, socket, session.memberId, ack)) {
          return;
        }

        const wasOffline = !member.online;
        const nowMs = ctx.now();
        member.lastSeenAt = nowMs;
        member.online = true;

        if (wasOffline) {
          state.warnings = computeWarnings(state.members);
        }
        await ctx.store.saveRoom(state);
        touchRoomActivity(ctx, session.roomCode, nowMs);
        if (wasOffline) {
          broadcastRoomState(ctx.io, state);
        }
      });
    } catch {
      sendError(socket, "Failed to process heartbeat.", ack);
    }
  });

  socket.on("disconnect", async () => {
    const sKey = socketRateKey(socket.id);
    ctx.rateLimiter.clear(socket.id);
    ctx.createRateLimiter.clear(sKey);
    ctx.joinRateLimiter.clear(sKey);
    try {
      await detachObserver(ctx, socket);
      await detachSocketFromCurrentRoom(ctx, socket);
    } catch {
      // Never crash the server on disconnect cleanup failure.
    }
  });
}

/**
 * Periodic sweep for expired member presence (60s), expired commit slots (5m),
 * empty room eviction (ROOM_TTL_MINUTES), and stale rate limiter keys.
 */
export async function sweepRooms(ctx: HandlerContext): Promise<void> {
  const nowMs = ctx.now();
  ctx.rateLimiter.prune(nowMs);
  ctx.createRateLimiter.prune(nowMs);
  ctx.joinRateLimiter.prune(nowMs);

  const roomCodes = await ctx.store.listRoomCodes();

  for (const roomCode of roomCodes) {
    await withRoomLock(ctx, roomCode, async () => {
      const state = await ctx.store.getRoom(roomCode);
      if (!state) {
        ctx.roomLastActivity.delete(roomCode);
        return;
      }

      let changed = false;

      // Expire inactive online members.
      for (const member of state.members) {
        if (member.online && nowMs - member.lastSeenAt >= ctx.presenceTimeoutMs) {
          member.online = false;
          member.files = [];
          member.activeFile = null;
          member.intent = "";
          ctx.activeSocketByMember.delete(member.memberId);
          removeMemberFromCommitSlot(state, member.memberId, nowMs, ctx.commitSlotTtlMs);
          changed = true;
        }
      }

      // Expire commit slot holder if TTL elapsed.
      if (
        state.commitSlot.holderMemberId !== null &&
        state.commitSlot.expiresAt !== null &&
        nowMs >= state.commitSlot.expiresAt
      ) {
        if (advanceCommitSlot(state, nowMs, ctx.commitSlotTtlMs)) {
          changed = true;
        }
      }

      // Evict room if it has no online members and has been idle for roomTtlMs.
      const hasOnlineMembers = state.members.some((m) => m.online);
      if (!hasOnlineMembers) {
        let lastActivityAt = ctx.roomLastActivity.get(roomCode);
        if (lastActivityAt === undefined) {
          lastActivityAt = state.members.reduce(
            (latest, member) => Math.max(latest, member.lastSeenAt),
            nowMs,
          );
          ctx.roomLastActivity.set(roomCode, lastActivityAt);
        }

        if (nowMs - lastActivityAt >= ctx.roomTtlMs) {
          for (const member of state.members) {
            ctx.activeSocketByMember.delete(member.memberId);
          }
          const observers = ctx.observersByRoom.get(roomCode);
          if (observers) {
            for (const observerSocketId of observers) {
              const observerSocket = ctx.io.sockets.sockets.get(observerSocketId);
              if (observerSocket) {
                observerSocket.emit(
                  EVENTS.ERROR_MESSAGE,
                  `Room "${roomCode}" has expired due to inactivity.`,
                );
                (observerSocket.data as SocketData).observingRoom = undefined;
                void observerSocket.leave(roomCode);
              }
            }
            ctx.observersByRoom.delete(roomCode);
          }
          ctx.roomLastActivity.delete(roomCode);
          await ctx.store.deleteRoom(roomCode);
          return;
        }
      }

      if (changed) {
        state.warnings = computeWarnings(state.members);
        await ctx.store.saveRoom(state);
        broadcastRoomState(ctx.io, state);
      }
    });
  }
}
