import type { RoomState } from "@proconnect/protocol";

/**
 * Minimal persistence boundary so Supabase Postgres can replace
 * InMemoryRoomStore in a later phase without changing socket handlers.
 */
export interface RoomStore {
  getRoom(roomCode: string): Promise<RoomState | null>;
  saveRoom(state: RoomState): Promise<void>;
  deleteRoom(roomCode: string): Promise<void>;
  listRoomCodes(): Promise<string[]>;
}

/**
 * In-memory Phase 1 RoomStore. Clones state on read and write so callers
 * never hold live references to internal store data.
 */
export class InMemoryRoomStore implements RoomStore {
  private readonly rooms = new Map<string, RoomState>();

  async getRoom(roomCode: string): Promise<RoomState | null> {
    const room = this.rooms.get(roomCode);
    return room ? structuredClone(room) : null;
  }

  async saveRoom(state: RoomState): Promise<void> {
    this.rooms.set(state.roomCode, structuredClone(state));
  }

  async deleteRoom(roomCode: string): Promise<void> {
    this.rooms.delete(roomCode);
  }

  async listRoomCodes(): Promise<string[]> {
    return Array.from(this.rooms.keys());
  }
}
