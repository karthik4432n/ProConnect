import { randomInt } from "node:crypto";
import { LIMITS, ROOM_CODE_ALPHABET } from "@proconnect/protocol";

export function generateRoomCode(length: number = LIMITS.ROOM_CODE_LENGTH): string {
  let code = "";
  for (let i = 0; i < length; i++) {
    const idx = randomInt(0, ROOM_CODE_ALPHABET.length);
    code += ROOM_CODE_ALPHABET[idx]!;
  }
  return code;
}
