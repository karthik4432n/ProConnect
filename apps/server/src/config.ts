export const DEFAULT_PORT = 3001;
export const DEFAULT_ROOM_TTL_MINUTES = 120;
const MAX_ROOM_TTL_MINUTES = 525_600; // 1 year

export interface ServerConfig {
  port: number;
  corsOrigin: string | string[];
  roomTtlMinutes: number;
}

export function parseCorsOrigin(raw: string | undefined): string | string[] {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === "*") {
    return "*";
  }
  const origins = trimmed
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  if (origins.length === 0) {
    return "*";
  }
  return origins.length === 1 ? origins[0]! : origins;
}

function parseStrictInt(
  name: string,
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return defaultValue;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${name} environment variable: "${trimmed}".`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < min || parsed > max) {
    throw new Error(
      `Invalid ${name} environment variable: "${trimmed}" (must be between ${min} and ${max}).`,
    );
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    port: parseStrictInt("PORT", env.PORT, DEFAULT_PORT, 0, 65535),
    corsOrigin: parseCorsOrigin(env.CORS_ORIGIN),
    roomTtlMinutes: parseStrictInt(
      "ROOM_TTL_MINUTES",
      env.ROOM_TTL_MINUTES,
      DEFAULT_ROOM_TTL_MINUTES,
      1,
      MAX_ROOM_TTL_MINUTES,
    ),
  };
}
