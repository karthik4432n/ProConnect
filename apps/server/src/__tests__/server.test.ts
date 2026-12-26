import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { io as createClient, type Socket } from "socket.io-client";
import {
  EVENTS,
  LIMITS,
  ROOM_CODE_ALPHABET,
  type CommitRequestAck,
  type ErrorAck,
  type RoomCreateAck,
  type RoomJoinAck,
  type RoomObserveAck,
  type RoomState,
} from "@proconnect/protocol";
import { loadConfig } from "../config.js";
import { SlidingWindowRateLimiter, normalizeClientIp } from "../rateLimiter.js";
import { createProConnectServer, type ProConnectServer } from "../server.js";

function connectClient(url: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createClient(url, {
      transports: ["websocket"],
      forceNew: true,
      reconnection: false,
    });
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", reject);
  });
}

function waitForEvent<T>(socket: Socket, event: string, timeoutMs = 3_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for event "${event}"`));
    }, timeoutMs);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function waitForState(
  socket: Socket,
  predicate: (state: RoomState) => boolean,
  timeoutMs = 3_000,
): Promise<RoomState> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(EVENTS.ROOM_STATE, onState);
      reject(new Error("Timed out waiting for matching room:state"));
    }, timeoutMs);
    const onState = (state: RoomState) => {
      if (predicate(state)) {
        clearTimeout(timer);
        socket.off(EVENTS.ROOM_STATE, onState);
        resolve(state);
      }
    };
    socket.on(EVENTS.ROOM_STATE, onState);
  });
}

function emitWithAck<T>(socket: Socket, event: string, payload?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Ack timeout for "${event}"`)), 3_000);
    const cb = (response: T) => {
      clearTimeout(timer);
      resolve(response);
    };
    if (payload === undefined) {
      socket.emit(event, cb);
    } else {
      socket.emit(event, payload, cb);
    }
  });
}

describe("ProConnect server integration", () => {
  let server: ProConnectServer;
  let url: string;
  let fakeNow: number;
  const clients: Socket[] = [];

  beforeEach(async () => {
    fakeNow = 1_700_000_000_000;
    server = createProConnectServer({
      corsOrigin: "*",
      sweepIntervalMs: 0, // Call server.sweep() deterministically in tests.
      now: () => fakeNow,
      rateLimitMaxEvents: 5,
      rateLimitWindowMs: 1_000,
    });
    const port = await server.start(0);
    url = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      if (c.connected) c.disconnect();
    }
    await server.close();
  });

  async function spawnClient(): Promise<Socket> {
    const c = await connectClient(url);
    clients.push(c);
    return c;
  }

  it("responds with { ok: true } on GET /health", async () => {
    const res = await fetch(`${url}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("1. creates a room, second client joins, and both see each other in room:state", async () => {
    const alice = await spawnClient();
    const bob = await spawnClient();

    const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "deadbeef1234",
      branch: "main",
      headSha: "1111111",
    });

    expect(created.roomCode).toHaveLength(LIMITS.ROOM_CODE_LENGTH);
    for (const ch of created.roomCode) {
      expect(ROOM_CODE_ALPHABET).toContain(ch);
    }
    expect(created.memberId).toBeTruthy();
    expect(created.state.members).toHaveLength(1);

    const aliceSeesBob = waitForState(alice, (s) => s.members.length === 2);
    const bobSeesBoth = waitForState(bob, (s) => s.members.length === 2);

    const joined = await emitWithAck<RoomJoinAck>(bob, EVENTS.ROOM_JOIN, {
      roomCode: created.roomCode.toLowerCase(), // verify case-insensitive normalization
      displayName: "Bob",
      repoHash: "deadbeef1234",
      branch: "main",
      headSha: "1111111",
    });

    expect(joined.memberId).toBeTruthy();
    expect(joined.memberId).not.toBe(created.memberId);

    const [stateAlice, stateBob] = await Promise.all([aliceSeesBob, bobSeesBoth]);
    expect(stateAlice.members.map((m) => m.displayName).sort()).toEqual(["Alice", "Bob"]);
    expect(stateBob.members.map((m) => m.displayName).sort()).toEqual(["Alice", "Bob"]);
  });

  it("2. emits a red warning to both clients when they claim overlapping lines in the same file", async () => {
    const alice = await spawnClient();
    const bob = await spawnClient();

    const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-overlap",
      branch: "main",
      headSha: "aaaa1111",
    });
    await emitWithAck<RoomJoinAck>(bob, EVENTS.ROOM_JOIN, {
      roomCode: created.roomCode,
      displayName: "Bob",
      repoHash: "repo-overlap",
      branch: "main",
      headSha: "aaaa1111",
    });

    alice.emit(EVENTS.PRESENCE_UPDATE, {
      activeFile: "src/index.ts",
      intent: "Refactoring startup",
      files: [{ path: "src/index.ts", ranges: [{ startLine: 10, endLine: 30 }], untracked: false, unsaved: true }],
      branch: "main",
      headSha: "aaaa1111",
    });

    const aliceRed = waitForState(alice, (s) => s.warnings.some((w) => w.level === "red"));
    const bobRed = waitForState(bob, (s) => s.warnings.some((w) => w.level === "red"));

    bob.emit(EVENTS.PRESENCE_UPDATE, {
      activeFile: "src/index.ts",
      intent: "Adding logging",
      files: [{ path: "src/index.ts", ranges: [{ startLine: 25, endLine: 40 }], untracked: false, unsaved: true }],
      branch: "main",
      headSha: "aaaa1111",
    });

    const [sA, sB] = await Promise.all([aliceRed, bobRed]);
    expect(sA.warnings[0]).toMatchObject({
      level: "red",
      type: "overlapping_ranges",
      path: "src/index.ts",
    });
    expect(sB.warnings[0]).toMatchObject({
      level: "red",
      type: "overlapping_ranges",
      path: "src/index.ts",
    });
  });

  it("3. manages commit slot FIFO queue: first granted, second queued, first releases, second granted", async () => {
    const alice = await spawnClient();
    const bob = await spawnClient();

    const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-slot",
      branch: "main",
      headSha: "1234567",
    });
    const bobJoined = await emitWithAck<RoomJoinAck>(bob, EVENTS.ROOM_JOIN, {
      roomCode: created.roomCode,
      displayName: "Bob",
      repoHash: "repo-slot",
      branch: "main",
      headSha: "1234567",
    });

    const aliceReq = await emitWithAck<CommitRequestAck>(alice, EVENTS.COMMIT_REQUEST);
    expect(aliceReq).toEqual({ granted: true, position: 0 });

    const bobReq = await emitWithAck<CommitRequestAck>(bob, EVENTS.COMMIT_REQUEST);
    expect(bobReq).toEqual({ granted: false, position: 1 });

    // Non-holder trying to release must not steal or clear Alice's slot.
    // Wait: Bob releasing removes Bob from queue, so instead test with a third check or just verify Alice releases -> Bob granted.
    const bobGrantedState = waitForState(
      bob,
      (s) => s.commitSlot.holderMemberId === bobJoined.memberId,
    );
    alice.emit(EVENTS.COMMIT_RELEASE);

    const state = await bobGrantedState;
    expect(state.commitSlot.holderMemberId).toBe(bobJoined.memberId);
    expect(state.commitSlot.queue).toEqual([]);
    expect(state.commitSlot.expiresAt).toBe(fakeNow + 5 * 60_000);
  });

  it("4. rejects invalid and code-containing payloads and keeps the server up", async () => {
    const alice = await spawnClient();

    const errorPromise = waitForEvent<string>(alice, EVENTS.ERROR_MESSAGE);
    const ack = await emitWithAck<ErrorAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-1",
      branch: "main",
      headSha: "not-a-sha!!!",
      content: "secret code",
    });

    const errMsg = await errorPromise;
    expect(errMsg.toLowerCase()).toContain("code content");
    expect(ack.error).toBe(errMsg);

    // Server must still handle valid requests cleanly afterwards.
    const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-1",
      branch: "main",
      headSha: "abcdef12",
    });
    expect(created.roomCode).toHaveLength(LIMITS.ROOM_CODE_LENGTH);

    const res = await fetch(`${url}/health`);
    expect(res.status).toBe(200);
  });

  it("5. rejects joining a room with a mismatched repoHash", async () => {
    const alice = await spawnClient();
    const bob = await spawnClient();

    const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-alpha",
      branch: "main",
      headSha: "1111111",
    });

    const bobError = waitForEvent<string>(bob, EVENTS.ERROR_MESSAGE);
    const joinAck = await emitWithAck<ErrorAck>(bob, EVENTS.ROOM_JOIN, {
      roomCode: created.roomCode,
      displayName: "Bob",
      repoHash: "repo-beta",
      branch: "main",
      headSha: "1111111",
    });

    const err = await bobError;
    expect(err.toLowerCase()).toContain("repohash");
    expect(joinAck.error).toBe(err);
  });

  it("reuses the member slot when rejoining with the same displayName", async () => {
    const alice1 = await spawnClient();
    const created = await emitWithAck<RoomCreateAck>(alice1, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-rejoin",
      branch: "main",
      headSha: "1111111",
    });

    const bob = await spawnClient();
    await emitWithAck<RoomJoinAck>(bob, EVENTS.ROOM_JOIN, {
      roomCode: created.roomCode,
      displayName: "Bob",
      repoHash: "repo-rejoin",
      branch: "main",
      headSha: "1111111",
    });

    alice1.disconnect();
    await waitForState(bob, (s) => s.members.some((m) => m.displayName === "Alice" && !m.online));

    const alice2 = await spawnClient();
    const rejoined = await emitWithAck<RoomJoinAck>(alice2, EVENTS.ROOM_JOIN, {
      roomCode: created.roomCode,
      displayName: "alice", // case-insensitive match
      repoHash: "repo-rejoin",
      branch: "main",
      headSha: "2222222",
    });

    expect(rejoined.memberId).toBe(created.memberId);
    expect(rejoined.state.members).toHaveLength(2);
    const aliceMember = rejoined.state.members.find((m) => m.memberId === created.memberId);
    expect(aliceMember?.online).toBe(true);
    expect(aliceMember?.headSha).toBe("2222222");
  });

  it("expires inactive members after 60s and auto-advances commit slots after 5 minutes", async () => {
    const alice = await spawnClient();
    const bob = await spawnClient();

    const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-ttl",
      branch: "main",
      headSha: "1111111",
    });
    const bobJoined = await emitWithAck<RoomJoinAck>(bob, EVENTS.ROOM_JOIN, {
      roomCode: created.roomCode,
      displayName: "Bob",
      repoHash: "repo-ttl",
      branch: "main",
      headSha: "1111111",
    });

    alice.emit(EVENTS.PRESENCE_UPDATE, {
      activeFile: "src/app.ts",
      intent: "Editing",
      files: [{ path: "src/app.ts", ranges: [{ startLine: 1, endLine: 10 }], untracked: false, unsaved: true }],
      branch: "main",
      headSha: "1111111",
    });
    bob.emit(EVENTS.PRESENCE_UPDATE, {
      activeFile: "src/app.ts",
      intent: "Editing",
      files: [{ path: "src/app.ts", ranges: [{ startLine: 1, endLine: 10 }], untracked: false, unsaved: true }],
      branch: "main",
      headSha: "1111111",
    });
    await waitForState(bob, (s) => s.warnings.some((w) => w.level === "red"));

    await emitWithAck<CommitRequestAck>(alice, EVENTS.COMMIT_REQUEST);
    await emitWithAck<CommitRequestAck>(bob, EVENTS.COMMIT_REQUEST);

    // Advance clock 61s, with Bob sending a heartbeat so only Alice expires.
    fakeNow += 61_000;
    bob.emit(EVENTS.HEARTBEAT);
    // Give socket event a tick to be processed.
    await new Promise((r) => setTimeout(r, 30));

    const afterSweep = waitForState(
      bob,
      (s) =>
        s.members.some((m) => m.memberId === created.memberId && !m.online && m.files.length === 0) &&
        s.warnings.length === 0 &&
        s.commitSlot.holderMemberId === bobJoined.memberId,
    );
    await server.sweep();
    const state1 = await afterSweep;
    expect(state1.warnings).toEqual([]);
    expect(state1.commitSlot.holderMemberId).toBe(bobJoined.memberId);

    // Advance 5 minutes so Bob's commit slot expires.
    fakeNow += 5 * 60_000;
    bob.emit(EVENTS.HEARTBEAT);
    await new Promise((r) => setTimeout(r, 30));

    const afterSlotExpiry = waitForState(bob, (s) => s.commitSlot.holderMemberId === null);
    await server.sweep();
    const state2 = await afterSlotExpiry;
    expect(state2.commitSlot.holderMemberId).toBeNull();
  });

  it("rate limits rapid presence updates without crashing", async () => {
    const alice = await spawnClient();
    await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-rl",
      branch: "main",
      headSha: "1111111",
    });

    const rateLimitError = waitForEvent<string>(alice, EVENTS.ERROR_MESSAGE);
    for (let i = 0; i < 8; i++) {
      alice.emit(EVENTS.PRESENCE_UPDATE, {
        activeFile: "src/app.ts",
        intent: `Update ${i}`,
        files: [],
        branch: "main",
        headSha: "1111111",
      });
    }

    const msg = await rateLimitError;
    expect(msg.toLowerCase()).toContain("rate limit");
  });

  it("auto-grants next queued member when commit slot holder disconnects and ignores non-holder release", async () => {
    const alice = await spawnClient();
    const bob = await spawnClient();
    const carol = await spawnClient();

    const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-dc",
      branch: "main",
      headSha: "1111111",
    });
    const bobJoined = await emitWithAck<RoomJoinAck>(bob, EVENTS.ROOM_JOIN, {
      roomCode: created.roomCode,
      displayName: "Bob",
      repoHash: "repo-dc",
      branch: "main",
      headSha: "1111111",
    });
    await emitWithAck<RoomJoinAck>(carol, EVENTS.ROOM_JOIN, {
      roomCode: created.roomCode,
      displayName: "Carol",
      repoHash: "repo-dc",
      branch: "main",
      headSha: "1111111",
    });

    expect(await emitWithAck<CommitRequestAck>(alice, EVENTS.COMMIT_REQUEST)).toEqual({
      granted: true,
      position: 0,
    });
    expect(await emitWithAck<CommitRequestAck>(bob, EVENTS.COMMIT_REQUEST)).toEqual({
      granted: false,
      position: 1,
    });

    // Carol is neither holder nor queued; releasing must not affect Alice or Bob.
    carol.emit(EVENTS.COMMIT_RELEASE);
    await new Promise((r) => setTimeout(r, 30));

    const bobStillQueued = await emitWithAck<CommitRequestAck>(bob, EVENTS.COMMIT_REQUEST);
    expect(bobStillQueued).toEqual({ granted: false, position: 1 });

    // When Alice disconnects, Bob automatically becomes the holder.
    const bobGranted = waitForState(
      bob,
      (s) => s.commitSlot.holderMemberId === bobJoined.memberId,
    );
    alice.disconnect();
    const state = await bobGranted;
    expect(state.commitSlot.holderMemberId).toBe(bobJoined.memberId);
  });

  it("re-binds a timed-out socket on heartbeat so later disconnect marks member offline", async () => {
    const alice = await spawnClient();
    const bob = await spawnClient();

    const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-rebind",
      branch: "main",
      headSha: "1111111",
    });
    await emitWithAck<RoomJoinAck>(bob, EVENTS.ROOM_JOIN, {
      roomCode: created.roomCode,
      displayName: "Bob",
      repoHash: "repo-rebind",
      branch: "main",
      headSha: "1111111",
    });

    // Expire Alice after 61s.
    fakeNow += 61_000;
    bob.emit(EVENTS.HEARTBEAT);
    await new Promise((r) => setTimeout(r, 30));
    const aliceExpired = waitForState(
      bob,
      (s) => s.members.some((m) => m.memberId === created.memberId && !m.online),
    );
    await server.sweep();
    await aliceExpired;

    // Alice wakes back up with a heartbeat (same socket).
    const aliceBack = waitForState(
      bob,
      (s) => s.members.some((m) => m.memberId === created.memberId && m.online),
    );
    alice.emit(EVENTS.HEARTBEAT);
    await aliceBack;

    // Now disconnecting Alice must mark her offline again (proves socket re-binding worked).
    const aliceOfflineAgain = waitForState(
      bob,
      (s) => s.members.some((m) => m.memberId === created.memberId && !m.online),
    );
    alice.disconnect();
    await aliceOfflineAgain;
  });

  it("rejects spoofed memberId on presence:update and validates server config", async () => {
    const alice = await spawnClient();
    const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-spoof",
      branch: "main",
      headSha: "1111111",
    });

    const errPromise = waitForEvent<string>(alice, EVENTS.ERROR_MESSAGE);
    alice.emit(EVENTS.PRESENCE_UPDATE, {
      memberId: "someone-else",
      activeFile: "src/app.ts",
      intent: "Spoof attempt",
      files: [],
      branch: "main",
      headSha: "1111111",
    });
    const err = await errPromise;
    expect(err.toLowerCase()).toContain("invalid payload");
    expect(created.memberId).toBeTruthy();

    expect(() => loadConfig({ PORT: "3001abc" })).toThrow();
    expect(() => loadConfig({ ROOM_TTL_MINUTES: "0" })).toThrow();
    expect(() => loadConfig({ ROOM_TTL_MINUTES: "30m" })).toThrow();
    expect(loadConfig({ PORT: "4000", CORS_ORIGIN: "https://a.example, https://b.example" })).toEqual({
      port: 4000,
      corsOrigin: ["https://a.example", "https://b.example"],
      roomTtlMinutes: 120,
    });
    expect(loadConfig({ ROOM_TTL_MINUTES: "45" }).roomTtlMinutes).toBe(45);
  });

  it("evicts an empty room past ROOM_TTL and returns the same error as an unknown code", async () => {
    let clock = 1_700_000_000_000;
    const ttlServer = createProConnectServer({
      corsOrigin: "*",
      sweepIntervalMs: 0,
      now: () => clock,
      presenceTimeoutMs: 60_000,
      roomTtlMs: 10_000,
    });
    const ttlPort = await ttlServer.start(0);
    const ttlUrl = `http://127.0.0.1:${ttlPort}`;

    try {
      const alice = await connectClient(ttlUrl);
      clients.push(alice);
      const bob = await connectClient(ttlUrl);
      clients.push(bob);

      const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
        displayName: "Alice",
        repoHash: "repo-evict",
        branch: "main",
        headSha: "1111111",
      });

      alice.disconnect();
      await new Promise((r) => setTimeout(r, 30));

      // Before TTL: room still exists.
      clock += 5_000;
      await ttlServer.sweep();
      expect(await ttlServer.store.getRoom(created.roomCode)).not.toBeNull();

      // Past TTL: room is evicted.
      clock += 6_000;
      await ttlServer.sweep();
      expect(await ttlServer.store.getRoom(created.roomCode)).toBeNull();

      const evictedAck = await emitWithAck<ErrorAck>(bob, EVENTS.ROOM_JOIN, {
        roomCode: created.roomCode,
        displayName: "Bob",
        repoHash: "repo-evict",
        branch: "main",
        headSha: "1111111",
      });

      // Unknown valid code must return the exact same error shape (just different code text).
      const unknownCode = created.roomCode === "22222222" ? "33333333" : "22222222";
      const unknownAck = await emitWithAck<ErrorAck>(bob, EVENTS.ROOM_JOIN, {
        roomCode: unknownCode,
        displayName: "Bob",
        repoHash: "repo-evict",
        branch: "main",
        headSha: "1111111",
      });

      expect(evictedAck.error).toBe(`Room "${created.roomCode}" was not found.`);
      expect(unknownAck.error).toBe(`Room "${unknownCode}" was not found.`);
    } finally {
      await ttlServer.close();
    }
  });

  it("never evicts a room with an online member even when quiet past ROOM_TTL", async () => {
    let clock = 1_700_000_000_000;
    const ttlServer = createProConnectServer({
      corsOrigin: "*",
      sweepIntervalMs: 0,
      now: () => clock,
      presenceTimeoutMs: 120_000,
      roomTtlMs: 10_000,
    });
    const ttlPort = await ttlServer.start(0);
    const ttlUrl = `http://127.0.0.1:${ttlPort}`;

    try {
      const alice = await connectClient(ttlUrl);
      clients.push(alice);
      const bob = await connectClient(ttlUrl);
      clients.push(bob);

      const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
        displayName: "Alice",
        repoHash: "repo-keep",
        branch: "main",
        headSha: "1111111",
      });

      // Advance well past roomTtlMs (10s) while keeping Alice online (under 120s presence timeout).
      clock += 30_000;
      await ttlServer.sweep();
      expect(await ttlServer.store.getRoom(created.roomCode)).not.toBeNull();

      const joined = await emitWithAck<RoomJoinAck>(bob, EVENTS.ROOM_JOIN, {
        roomCode: created.roomCode,
        displayName: "Bob",
        repoHash: "repo-keep",
        branch: "main",
        headSha: "1111111",
      });
      expect(joined.memberId).toBeTruthy();
      expect(joined.state.members).toHaveLength(2);
    } finally {
      await ttlServer.close();
    }
  });

  it("rate limits room:create and room:join while keeping the server up", async () => {
    let clock = 1_700_000_000_000;
    const rlServer = createProConnectServer({
      corsOrigin: "*",
      sweepIntervalMs: 0,
      now: () => clock,
      createRateLimitMaxEvents: 2,
      createRateLimitWindowMs: 60_000,
      joinRateLimitMaxEvents: 2,
      joinRateLimitWindowMs: 60_000,
    });
    const rlPort = await rlServer.start(0);
    const rlUrl = `http://127.0.0.1:${rlPort}`;

    try {
      const alice = await connectClient(rlUrl);
      clients.push(alice);
      const bob = await connectClient(rlUrl);
      clients.push(bob);

      const first = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
        displayName: "Alice",
        repoHash: "repo-rl-room",
        branch: "main",
        headSha: "1111111",
      });
      await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
        displayName: "Alice",
        repoHash: "repo-rl-room",
        branch: "main",
        headSha: "1111111",
      });

      const createErrEvent = waitForEvent<string>(alice, EVENTS.ERROR_MESSAGE);
      const blockedCreate = await emitWithAck<ErrorAck>(alice, EVENTS.ROOM_CREATE, {
        displayName: "Alice",
        repoHash: "repo-rl-room",
        branch: "main",
        headSha: "1111111",
      });
      expect(await createErrEvent).toMatch(/rate limit/i);
      expect(blockedCreate.error).toMatch(/rate limit/i);
      expect(alice.connected).toBe(true);

      // Server stays healthy and still serves joins on the separate join limiter.
      expect((await fetch(`${rlUrl}/health`)).status).toBe(200);
      await emitWithAck<RoomJoinAck>(bob, EVENTS.ROOM_JOIN, {
        roomCode: first.roomCode,
        displayName: "Bob",
        repoHash: "repo-rl-room",
        branch: "main",
        headSha: "1111111",
      });
      await emitWithAck<RoomJoinAck>(bob, EVENTS.ROOM_JOIN, {
        roomCode: first.roomCode,
        displayName: "Bob",
        repoHash: "repo-rl-room",
        branch: "main",
        headSha: "1111111",
      });

      const joinErrEvent = waitForEvent<string>(bob, EVENTS.ERROR_MESSAGE);
      const blockedJoin = await emitWithAck<ErrorAck>(bob, EVENTS.ROOM_JOIN, {
        roomCode: first.roomCode,
        displayName: "Bob",
        repoHash: "repo-rl-room",
        branch: "main",
        headSha: "1111111",
      });
      expect(await joinErrEvent).toMatch(/rate limit/i);
      expect(blockedJoin.error).toMatch(/rate limit/i);
      expect(bob.connected).toBe(true);

      // After the window elapses, create works again.
      clock += 60_001;
      await rlServer.sweep();
      const afterReset = await emitWithAck<RoomCreateAck>(bob, EVENTS.ROOM_CREATE, {
        displayName: "Bob",
        repoHash: "repo-rl-room",
        branch: "main",
        headSha: "1111111",
      });
      expect(afterReset.roomCode).toBeTruthy();
    } finally {
      await rlServer.close();
    }
  });

  it("counts failed room:join attempts double toward the join rate limit", async () => {
    const clock = 1_700_000_000_000;
    const rlServer = createProConnectServer({
      corsOrigin: "*",
      sweepIntervalMs: 0,
      now: () => clock,
      joinRateLimitMaxEvents: 4,
      joinRateLimitWindowMs: 60_000,
      joinFailureCost: 2,
    });
    const rlPort = await rlServer.start(0);
    const rlUrl = `http://127.0.0.1:${rlPort}`;

    try {
      const alice = await connectClient(rlUrl);
      clients.push(alice);
      const bob = await connectClient(rlUrl);
      clients.push(bob);

      const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
        displayName: "Alice",
        repoHash: "repo-dbl",
        branch: "main",
        headSha: "1111111",
      });

      // 2 failed joins * cost 2 = 4 (fills the limit of 4 completely).
      const fail1 = await emitWithAck<ErrorAck>(bob, EVENTS.ROOM_JOIN, {
        roomCode: created.roomCode,
        displayName: "Bob",
        repoHash: "wrong-hash",
        branch: "main",
        headSha: "1111111",
      });
      expect(fail1.error).toMatch(/repohash/i);

      const fail2 = await emitWithAck<ErrorAck>(bob, EVENTS.ROOM_JOIN, {
        roomCode: created.roomCode,
        displayName: "Bob",
        repoHash: "wrong-hash",
        branch: "main",
        headSha: "1111111",
      });
      expect(fail2.error).toMatch(/repohash/i);

      // 3rd attempt (even valid!) must be rejected by rate limit.
      const blocked = await emitWithAck<ErrorAck>(bob, EVENTS.ROOM_JOIN, {
        roomCode: created.roomCode,
        displayName: "Bob",
        repoHash: "repo-dbl",
        branch: "main",
        headSha: "1111111",
      });
      expect(blocked.error).toMatch(/rate limit/i);
    } finally {
      await rlServer.close();
    }
  });

  it("prunes expired IP keys and normalizes IPv6-mapped IPv4 addresses", () => {
    expect(normalizeClientIp("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeClientIp(undefined)).toBe("unknown");

    const limiter = new SlidingWindowRateLimiter({ maxEvents: 2, windowMs: 1_000 });
    expect(limiter.allowBoth("sock:1", "ip:1.2.3.4", 1_000)).toBe(true);
    expect(limiter.allowBoth("sock:2", "ip:1.2.3.4", 1_100)).toBe(true);
    // Socket 3 is fresh, but IP is at limit 2.
    expect(limiter.allowBoth("sock:3", "ip:1.2.3.4", 1_200)).toBe(false);
    expect(limiter.trackedKeys).toBe(3);

    // Pruning after window clears all stale keys so memory returns to 0.
    expect(limiter.prune(2_500)).toBe(3);
    expect(limiter.trackedKeys).toBe(0);
  });

  it("keeps client membership, claims, and commit slot intact when joining a nonexistent room fails", async () => {
    const alice = await spawnClient();
    const bob = await spawnClient();

    const roomA = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-switch-fail",
      branch: "main",
      headSha: "1111111",
    });
    await emitWithAck<RoomJoinAck>(bob, EVENTS.ROOM_JOIN, {
      roomCode: roomA.roomCode,
      displayName: "Bob",
      repoHash: "repo-switch-fail",
      branch: "main",
      headSha: "1111111",
    });

    const aliceClaimed = waitForState(
      bob,
      (s) => s.members.some((m) => m.memberId === roomA.memberId && m.files.length === 1),
    );
    alice.emit(EVENTS.PRESENCE_UPDATE, {
      activeFile: "src/app.ts",
      intent: "Editing Room A",
      files: [{ path: "src/app.ts", ranges: [{ startLine: 1, endLine: 10 }], untracked: false, unsaved: true }],
      branch: "main",
      headSha: "1111111",
    });
    await aliceClaimed;

    expect(await emitWithAck<CommitRequestAck>(alice, EVENTS.COMMIT_REQUEST)).toEqual({
      granted: true,
      position: 0,
    });
    expect(await emitWithAck<CommitRequestAck>(bob, EVENTS.COMMIT_REQUEST)).toEqual({
      granted: false,
      position: 1,
    });

    const nonexistentCode = roomA.roomCode === "22222222" ? "33333333" : "22222222";
    const failAck = await emitWithAck<ErrorAck>(alice, EVENTS.ROOM_JOIN, {
      roomCode: nonexistentCode,
      displayName: "Alice",
      repoHash: "repo-switch-fail",
      branch: "main",
      headSha: "1111111",
    });
    expect(failAck.error).toBe(`Room "${nonexistentCode}" was not found.`);

    const stateA = await server.store.getRoom(roomA.roomCode);
    const aliceInA = stateA?.members.find((m) => m.memberId === roomA.memberId);
    expect(aliceInA?.online).toBe(true);
    expect(aliceInA?.files).toHaveLength(1);
    expect(aliceInA?.activeFile).toBe("src/app.ts");
    expect(stateA?.commitSlot.holderMemberId).toBe(roomA.memberId);
  });

  it("releases the old room's commit slot to the next queued member on a successful room switch", async () => {
    const alice = await spawnClient();
    const bob = await spawnClient();
    const carol = await spawnClient();

    const roomA = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-switch-ok",
      branch: "main",
      headSha: "1111111",
    });
    const bobInA = await emitWithAck<RoomJoinAck>(bob, EVENTS.ROOM_JOIN, {
      roomCode: roomA.roomCode,
      displayName: "Bob",
      repoHash: "repo-switch-ok",
      branch: "main",
      headSha: "1111111",
    });

    const roomB = await emitWithAck<RoomCreateAck>(carol, EVENTS.ROOM_CREATE, {
      displayName: "Carol",
      repoHash: "repo-switch-ok",
      branch: "main",
      headSha: "1111111",
    });

    expect(await emitWithAck<CommitRequestAck>(alice, EVENTS.COMMIT_REQUEST)).toEqual({
      granted: true,
      position: 0,
    });
    expect(await emitWithAck<CommitRequestAck>(bob, EVENTS.COMMIT_REQUEST)).toEqual({
      granted: false,
      position: 1,
    });

    const bobPromoted = waitForState(
      bob,
      (s) =>
        s.roomCode === roomA.roomCode &&
        s.commitSlot.holderMemberId === bobInA.memberId &&
        s.members.some((m) => m.memberId === roomA.memberId && !m.online),
    );

    const switched = await emitWithAck<RoomJoinAck>(alice, EVENTS.ROOM_JOIN, {
      roomCode: roomB.roomCode,
      displayName: "Alice",
      repoHash: "repo-switch-ok",
      branch: "main",
      headSha: "1111111",
    });

    expect(switched.state.roomCode).toBe(roomB.roomCode);
    expect(switched.state.members.map((m) => m.displayName).sort()).toEqual(["Alice", "Carol"]);

    const stateA = await bobPromoted;
    expect(stateA.commitSlot.holderMemberId).toBe(bobInA.memberId);
    expect(stateA.commitSlot.queue).toEqual([]);
  });

  it("allows read-only observer to watch updates without appearing in members or warnings", async () => {
    const alice = await spawnClient();
    const bob = await spawnClient();
    const observer = await spawnClient();

    const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-observe",
      branch: "main",
      headSha: "1111111",
    });

    const observed = await emitWithAck<RoomObserveAck>(observer, EVENTS.ROOM_OBSERVE, {
      roomCode: created.roomCode.toLowerCase(),
    });
    expect(observed.state.roomCode).toBe(created.roomCode);
    expect(observed.state.members).toHaveLength(1);
    expect(observed.state.warnings).toEqual([]);

    const observerSeesBob = waitForState(observer, (s) => s.members.length === 2);
    await emitWithAck<RoomJoinAck>(bob, EVENTS.ROOM_JOIN, {
      roomCode: created.roomCode,
      displayName: "Bob",
      repoHash: "repo-observe",
      branch: "main",
      headSha: "1111111",
    });
    const stateWithBob = await observerSeesBob;
    expect(stateWithBob.members.map((m) => m.displayName).sort()).toEqual(["Alice", "Bob"]);

    // Presence update from Alice reaches observer.
    const observerSeesPresence = waitForState(
      observer,
      (s) => s.members.some((m) => m.displayName === "Alice" && m.intent === "Watching test"),
    );
    alice.emit(EVENTS.PRESENCE_UPDATE, {
      activeFile: "src/index.ts",
      intent: "Watching test",
      files: [{ path: "src/index.ts", ranges: [{ startLine: 1, endLine: 5 }], untracked: false, unsaved: true }],
      branch: "main",
      headSha: "1111111",
    });
    const afterPresence = await observerSeesPresence;
    expect(afterPresence.members).toHaveLength(2);
    expect(afterPresence.warnings).toEqual([]);
  });

  it("rejects observer presence/commit/heartbeat, rejects unknown keys, and prevents members from observing", async () => {
    const alice = await spawnClient();
    const observer = await spawnClient();

    const created = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
      displayName: "Alice",
      repoHash: "repo-obs-guard",
      branch: "main",
      headSha: "1111111",
    });

    // Reject unknown keys and code-content fields on room:observe.
    const badObs = await emitWithAck<ErrorAck>(observer, EVENTS.ROOM_OBSERVE, {
      roomCode: created.roomCode,
      content: "secret",
    });
    expect(badObs.error.toLowerCase()).toContain("code content");

    // Member cannot observe a room.
    const memberObsErr = await emitWithAck<ErrorAck>(alice, EVENTS.ROOM_OBSERVE, {
      roomCode: created.roomCode,
    });
    expect(memberObsErr.error.toLowerCase()).toContain("members cannot observe");

    // Valid observer cannot perform member-only actions.
    await emitWithAck<RoomObserveAck>(observer, EVENTS.ROOM_OBSERVE, {
      roomCode: created.roomCode,
    });

    const pErr = waitForEvent<string>(observer, EVENTS.ERROR_MESSAGE);
    observer.emit(EVENTS.PRESENCE_UPDATE, {
      activeFile: "src/a.ts",
      intent: "No",
      files: [],
      branch: "main",
      headSha: "1111111",
    });
    expect((await pErr).toLowerCase()).toContain("read-only");

    const commitAck = await emitWithAck<ErrorAck>(observer, EVENTS.COMMIT_REQUEST);
    expect(commitAck.error.toLowerCase()).toContain("read-only");

    const relErr = waitForEvent<string>(observer, EVENTS.ERROR_MESSAGE);
    observer.emit(EVENTS.COMMIT_RELEASE);
    expect((await relErr).toLowerCase()).toContain("read-only");

    const hbErr = waitForEvent<string>(observer, EVENTS.ERROR_MESSAGE);
    observer.emit(EVENTS.HEARTBEAT);
    expect((await hbErr).toLowerCase()).toContain("read-only");
  });

  it("rate limits failed room:observe attempts double and handles observer switch/disconnect cleanly", async () => {
    const clock = 1_700_000_000_000;
    const rlServer = createProConnectServer({
      corsOrigin: "*",
      sweepIntervalMs: 0,
      now: () => clock,
      joinRateLimitMaxEvents: 4,
      joinRateLimitWindowMs: 60_000,
      joinFailureCost: 2,
    });
    const rlPort = await rlServer.start(0);
    const rlUrl = `http://127.0.0.1:${rlPort}`;

    try {
      const obs = await connectClient(rlUrl);
      clients.push(obs);

      const fail1 = await emitWithAck<ErrorAck>(obs, EVENTS.ROOM_OBSERVE, {
        roomCode: "22222222",
      });
      expect(fail1.error).toBe('Room "22222222" was not found.');

      const fail2 = await emitWithAck<ErrorAck>(obs, EVENTS.ROOM_OBSERVE, {
        roomCode: "33333333",
      });
      expect(fail2.error).toBe('Room "33333333" was not found.');

      // 2 failed observes * cost 2 = 4 -> next attempt blocked by join rate limit.
      const blocked = await emitWithAck<ErrorAck>(obs, EVENTS.ROOM_OBSERVE, {
        roomCode: "44444444",
      });
      expect(blocked.error).toMatch(/rate limit/i);

      obs.disconnect();
    } finally {
      await rlServer.close();
    }
  });

  it("switches observer cleanly, evicts empty observed room, and notifies attached observer", async () => {
    let clock = 1_700_000_000_000;
    const ttlServer = createProConnectServer({
      corsOrigin: "*",
      sweepIntervalMs: 0,
      now: () => clock,
      presenceTimeoutMs: 60_000,
      roomTtlMs: 10_000,
    });
    const ttlPort = await ttlServer.start(0);
    const ttlUrl = `http://127.0.0.1:${ttlPort}`;

    try {
      const alice = await connectClient(ttlUrl);
      clients.push(alice);
      const bob = await connectClient(ttlUrl);
      clients.push(bob);
      const observer = await connectClient(ttlUrl);
      clients.push(observer);

      const roomA = await emitWithAck<RoomCreateAck>(alice, EVENTS.ROOM_CREATE, {
        displayName: "Alice",
        repoHash: "repo-obs-evict-a",
        branch: "main",
        headSha: "1111111",
      });
      const roomB = await emitWithAck<RoomCreateAck>(bob, EVENTS.ROOM_CREATE, {
        displayName: "Bob",
        repoHash: "repo-obs-evict-b",
        branch: "main",
        headSha: "1111111",
      });

      await emitWithAck<RoomObserveAck>(observer, EVENTS.ROOM_OBSERVE, {
        roomCode: roomA.roomCode,
      });
      // Switch observer to roomB cleanly.
      const obsB = await emitWithAck<RoomObserveAck>(observer, EVENTS.ROOM_OBSERVE, {
        roomCode: roomB.roomCode,
      });
      expect(obsB.state.roomCode).toBe(roomB.roomCode);

      // Disconnect Bob so roomB has no online members, then advance past roomTtlMs.
      bob.disconnect();
      await new Promise((r) => setTimeout(r, 30));

      const expiryNotice = waitForEvent<string>(observer, EVENTS.ERROR_MESSAGE);
      clock += 11_000;
      await ttlServer.sweep();

      expect(await expiryNotice).toContain("expired");
      expect(await ttlServer.store.getRoom(roomB.roomCode)).toBeNull();

      // Observer socket can now observe roomA cleanly after roomB evicted.
      const obsAAgain = await emitWithAck<RoomObserveAck>(observer, EVENTS.ROOM_OBSERVE, {
        roomCode: roomA.roomCode,
      });
      expect(obsAAgain.state.roomCode).toBe(roomA.roomCode);
      observer.disconnect();
    } finally {
      await ttlServer.close();
    }
  });

  it("serves dashboard dist when present and keeps /health intact whether dist exists or not", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "proconnect-dash-"));
    const indexHtml = "<!doctype html><html><body>ProConnect Test Dashboard</body></html>";
    writeFileSync(join(tempDir, "index.html"), indexHtml, "utf8");

    const withDash = createProConnectServer({
      corsOrigin: "*",
      sweepIntervalMs: 0,
      dashboardDistDir: tempDir,
    });
    const withoutDash = createProConnectServer({
      corsOrigin: "*",
      sweepIntervalMs: 0,
      dashboardDistDir: join(tempDir, "missing"),
    });

    try {
      const p1 = await withDash.start(0);
      const r1 = await fetch(`http://127.0.0.1:${p1}/`);
      expect(r1.status).toBe(200);
      expect(await r1.text()).toContain("ProConnect Test Dashboard");
      expect(await (await fetch(`http://127.0.0.1:${p1}/health`)).json()).toEqual({ ok: true });

      const p2 = await withoutDash.start(0);
      const r2 = await fetch(`http://127.0.0.1:${p2}/`);
      expect(r2.status).toBe(200);
      expect(await r2.text()).toContain("Dashboard build not found");
      expect(await (await fetch(`http://127.0.0.1:${p2}/health`)).json()).toEqual({ ok: true });
    } finally {
      await withDash.close();
      await withoutDash.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
