import { io, type Socket } from "socket.io-client";
import {
  EVENTS,
  type CommitRequestAck,
  type ErrorAck,
  type PresenceUpdatePayload,
  type RoomCreateAck,
  type RoomJoinAck,
  type RoomState,
} from "@proconnect/protocol";

export const HEARTBEAT_INTERVAL_MS = 20_000;
const CONNECT_TIMEOUT_MS = 8_000;
const ACK_TIMEOUT_MS = 8_000;

export interface SessionJoinParams {
  displayName: string;
  repoHash: string;
  branch: string;
  headSha: string;
}

export interface ProConnectClientCallbacks {
  onRoomState: (state: RoomState, memberId: string) => void;
  onServerError: (message: string) => void;
  onSlotGrantedFromQueue: (roomCode: string) => void;
  onRejoined: (state: RoomState, memberId: string) => void;
  onLog: (message: string) => void;
}

function isErrorAck(value: unknown): value is ErrorAck {
  return (
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    typeof (value as { error: unknown }).error === "string"
  );
}

/**
 * Manages the Socket.IO connection, heartbeat timer, auto-rejoin on reconnect,
 * and queued commit-slot grant notifications.
 */
export class ProConnectClient {
  private socket: Socket | null = null;
  private serverUrl: string | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  private roomCode: string | null = null;
  private memberId: string | null = null;
  private sessionParams: SessionJoinParams | null = null;
  private latestState: RoomState | null = null;
  private wasQueuedForSlot = false;
  private lastKnownHolderId: string | null = null;
  private autoRejoinEnabled = false;
  private rejoinInFlight = false;

  constructor(private readonly callbacks: ProConnectClientCallbacks) {}

  get currentRoomCode(): string | null {
    return this.roomCode;
  }

  get currentMemberId(): string | null {
    return this.memberId;
  }

  get currentState(): RoomState | null {
    return this.latestState;
  }

  get isInRoom(): boolean {
    return this.roomCode !== null && this.memberId !== null;
  }

  updateSessionGit(branch: string, headSha: string, repoHash: string): void {
    if (this.sessionParams) {
      this.sessionParams = {
        ...this.sessionParams,
        branch,
        headSha,
        repoHash,
      };
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.socket?.connected && this.isInRoom) {
        this.socket.emit(EVENTS.HEARTBEAT);
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private handleRoomState(state: RoomState): void {
    this.latestState = state;
    if (!this.memberId) return;

    const myId = this.memberId;
    const prevHolder = this.lastKnownHolderId;
    const holderId = state.commitSlot.holderMemberId;
    const inQueue = state.commitSlot.queue.includes(myId);

    if (this.wasQueuedForSlot && holderId === myId && prevHolder !== myId) {
      this.wasQueuedForSlot = false;
      this.callbacks.onSlotGrantedFromQueue(state.roomCode);
    } else if (inQueue) {
      this.wasQueuedForSlot = true;
    } else if (holderId !== myId) {
      this.wasQueuedForSlot = false;
    }

    this.lastKnownHolderId = holderId;
    this.callbacks.onRoomState(state, myId);
  }

  async ensureConnected(serverUrl: string): Promise<void> {
    if (this.socket && this.serverUrl === serverUrl && this.socket.connected) {
      return;
    }

    if (this.socket && this.serverUrl !== serverUrl) {
      this.disconnect();
    }

    if (!this.socket) {
      this.serverUrl = serverUrl;
      const socket = io(serverUrl, {
        autoConnect: false,
        reconnection: true,
        reconnectionDelay: 1_000,
        reconnectionDelayMax: 15_000,
        transports: ["websocket", "polling"],
        timeout: CONNECT_TIMEOUT_MS,
      });

      socket.on(EVENTS.ROOM_STATE, (state: RoomState) => {
        this.handleRoomState(state);
      });

      socket.on(EVENTS.ERROR_MESSAGE, (message: string) => {
        this.callbacks.onLog(`Server error: ${message}`);
        this.callbacks.onServerError(message);
      });

      socket.on("connect", () => {
        this.callbacks.onLog(`Connected to ${serverUrl}`);
        if (this.autoRejoinEnabled && this.roomCode && this.sessionParams) {
          void this.performAutoRejoin();
        }
      });

      socket.on("disconnect", (reason) => {
        this.callbacks.onLog(`Disconnected from server (${reason}).`);
      });

      this.socket = socket;
    }

    const socket = this.socket;
    await new Promise<void>((resolve, reject) => {
      const onConnect = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        if (!this.autoRejoinEnabled) {
          this.disconnect();
        }
        reject(new Error(`Could not reach ProConnect server at ${serverUrl}.`));
      };
      const timer = setTimeout(() => {
        cleanup();
        if (!this.autoRejoinEnabled) {
          this.disconnect();
        }
        reject(new Error(`Could not reach ProConnect server at ${serverUrl}.`));
      }, CONNECT_TIMEOUT_MS);
      const cleanup = () => {
        clearTimeout(timer);
        socket.off("connect", onConnect);
        socket.off("connect_error", onError);
      };

      socket.once("connect", onConnect);
      socket.once("connect_error", onError);
      socket.connect();
    });
  }

  private async performAutoRejoin(): Promise<void> {
    if (this.rejoinInFlight || !this.roomCode || !this.sessionParams || !this.socket?.connected) {
      return;
    }
    this.rejoinInFlight = true;
    try {
      const ack = await this.emitWithAck<RoomJoinAck | ErrorAck>(EVENTS.ROOM_JOIN, {
        roomCode: this.roomCode,
        displayName: this.sessionParams.displayName,
        repoHash: this.sessionParams.repoHash,
        branch: this.sessionParams.branch,
        headSha: this.sessionParams.headSha,
      });
      if (isErrorAck(ack)) {
        this.callbacks.onLog(`Auto-rejoin failed: ${ack.error}`);
        this.stopHeartbeat();
        return;
      }
      this.memberId = ack.memberId;
      this.lastKnownHolderId = ack.state.commitSlot.holderMemberId;
      this.latestState = ack.state;
      this.startHeartbeat();
      this.callbacks.onLog(`Rejoined room ${this.roomCode}.`);
      this.callbacks.onRejoined(ack.state, ack.memberId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onLog(`Auto-rejoin error: ${msg}`);
    } finally {
      this.rejoinInFlight = false;
    }
  }

  private emitWithAck<T>(event: string, payload?: unknown): Promise<T> {
    const socket = this.socket;
    if (!socket || !socket.connected) {
      return Promise.reject(
        new Error(
          this.serverUrl
            ? `Not connected to ProConnect server at ${this.serverUrl}.`
            : "Not connected to a ProConnect server.",
        ),
      );
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for server response to ${event}.`));
      }, ACK_TIMEOUT_MS);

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

  async createRoom(serverUrl: string, params: SessionJoinParams): Promise<RoomCreateAck> {
    await this.ensureConnected(serverUrl);
    const ack = await this.emitWithAck<RoomCreateAck | ErrorAck>(EVENTS.ROOM_CREATE, {
      displayName: params.displayName,
      repoHash: params.repoHash,
      branch: params.branch,
      headSha: params.headSha,
    });
    if (isErrorAck(ack)) {
      throw new Error(ack.error);
    }

    this.roomCode = ack.roomCode;
    this.memberId = ack.memberId;
    this.sessionParams = { ...params };
    this.latestState = ack.state;
    this.lastKnownHolderId = ack.state.commitSlot.holderMemberId;
    this.wasQueuedForSlot = false;
    this.autoRejoinEnabled = true;
    this.startHeartbeat();
    this.callbacks.onRoomState(ack.state, ack.memberId);
    return ack;
  }

  async joinRoom(
    serverUrl: string,
    roomCode: string,
    params: SessionJoinParams,
  ): Promise<RoomJoinAck> {
    await this.ensureConnected(serverUrl);
    const normalizedCode = roomCode.trim().toUpperCase();
    const ack = await this.emitWithAck<RoomJoinAck | ErrorAck>(EVENTS.ROOM_JOIN, {
      roomCode: normalizedCode,
      displayName: params.displayName,
      repoHash: params.repoHash,
      branch: params.branch,
      headSha: params.headSha,
    });
    if (isErrorAck(ack)) {
      throw new Error(ack.error);
    }

    this.roomCode = normalizedCode;
    this.memberId = ack.memberId;
    this.sessionParams = { ...params };
    this.latestState = ack.state;
    this.lastKnownHolderId = ack.state.commitSlot.holderMemberId;
    this.wasQueuedForSlot = ack.state.commitSlot.queue.includes(ack.memberId);
    this.autoRejoinEnabled = true;
    this.startHeartbeat();
    this.callbacks.onRoomState(ack.state, ack.memberId);
    return ack;
  }

  sendPresence(payload: PresenceUpdatePayload): void {
    if (!this.socket?.connected || !this.isInRoom) {
      return;
    }
    this.socket.emit(EVENTS.PRESENCE_UPDATE, payload);
  }

  async requestCommitSlot(): Promise<CommitRequestAck> {
    if (!this.isInRoom) {
      throw new Error("Join or create a ProConnect room first.");
    }
    const ack = await this.emitWithAck<CommitRequestAck | ErrorAck>(EVENTS.COMMIT_REQUEST);
    if (isErrorAck(ack)) {
      throw new Error(ack.error);
    }
    if (ack.granted) {
      this.wasQueuedForSlot = false;
    } else {
      this.wasQueuedForSlot = true;
    }
    return ack;
  }

  releaseCommitSlot(): void {
    if (!this.socket?.connected || !this.isInRoom) {
      throw new Error("Join or create a ProConnect room first.");
    }
    this.wasQueuedForSlot = false;
    this.socket.emit(EVENTS.COMMIT_RELEASE);
  }

  disconnect(): void {
    this.autoRejoinEnabled = false;
    this.rejoinInFlight = false;
    this.stopHeartbeat();
    this.roomCode = null;
    this.memberId = null;
    this.sessionParams = null;
    this.latestState = null;
    this.wasQueuedForSlot = false;
    this.lastKnownHolderId = null;

    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }
    this.serverUrl = null;
  }
}
