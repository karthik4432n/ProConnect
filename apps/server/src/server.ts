import { existsSync } from "node:fs";
import http from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import { Server } from "socket.io";
import { LIMITS, TIMEOUTS } from "@proconnect/protocol";
import { DEFAULT_ROOM_TTL_MINUTES } from "./config.js";
import {
  registerSocketHandlers,
  sweepRooms,
  type HandlerContext,
  type ProConnectSocket,
} from "./handlers.js";
import { RATE_LIMITS, SlidingWindowRateLimiter } from "./rateLimiter.js";
import { InMemoryRoomStore, type RoomStore } from "./store.js";

const DEFAULT_DASHBOARD_DIST_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../dashboard/dist",
);

export interface ProConnectServerOptions {
  corsOrigin?: string | string[];
  store?: RoomStore;
  dashboardDistDir?: string;
  presenceTimeoutMs?: number;
  commitSlotTtlMs?: number;
  roomTtlMs?: number;
  sweepIntervalMs?: number;
  rateLimitMaxEvents?: number;
  rateLimitWindowMs?: number;
  createRateLimitMaxEvents?: number;
  createRateLimitWindowMs?: number;
  joinRateLimitMaxEvents?: number;
  joinRateLimitWindowMs?: number;
  joinFailureCost?: number;
  now?: () => number;
}

export interface ProConnectServer {
  app: express.Express;
  httpServer: http.Server;
  io: Server;
  store: RoomStore;
  start: (port: number) => Promise<number>;
  close: () => Promise<void>;
  sweep: () => Promise<void>;
}

export function createProConnectServer(
  options: ProConnectServerOptions = {},
): ProConnectServer {
  const corsOrigin = options.corsOrigin ?? "*";
  const store = options.store ?? new InMemoryRoomStore();
  const rateLimiter = new SlidingWindowRateLimiter({
    maxEvents: options.rateLimitMaxEvents ?? RATE_LIMITS.PRESENCE_MAX_EVENTS,
    windowMs: options.rateLimitWindowMs ?? RATE_LIMITS.PRESENCE_WINDOW_MS,
  });
  const createRateLimiter = new SlidingWindowRateLimiter({
    maxEvents: options.createRateLimitMaxEvents ?? RATE_LIMITS.CREATE_MAX_EVENTS,
    windowMs: options.createRateLimitWindowMs ?? RATE_LIMITS.CREATE_WINDOW_MS,
  });
  const joinRateLimiter = new SlidingWindowRateLimiter({
    maxEvents: options.joinRateLimitMaxEvents ?? RATE_LIMITS.JOIN_MAX_EVENTS,
    windowMs: options.joinRateLimitWindowMs ?? RATE_LIMITS.JOIN_WINDOW_MS,
  });

  const app = express();
  app.disable("x-powered-by");
  app.use(cors({ origin: corsOrigin }));

  app.get("/health", (_req, res) => {
    res.status(200).json({ ok: true });
  });

  const dashboardDistDir = options.dashboardDistDir ?? DEFAULT_DASHBOARD_DIST_DIR;
  const dashboardIndexPath = resolve(dashboardDistDir, "index.html");
  if (existsSync(dashboardIndexPath)) {
    app.use(express.static(dashboardDistDir));
    app.get("*", (req, res, next) => {
      if (req.path === "/health" || req.path.startsWith("/socket.io")) {
        next();
        return;
      }
      res.sendFile(dashboardIndexPath);
    });
  } else {
    app.get("/", (_req, res) => {
      res.status(200).type("text/plain").send("ProConnect server is running. Dashboard build not found.");
    });
  }

  const httpServer = http.createServer(app);
  const io = new Server(httpServer, {
    cors: {
      origin: corsOrigin,
      methods: ["GET", "POST"],
    },
    maxHttpBufferSize: LIMITS.MAX_HTTP_BUFFER_SIZE_BYTES,
  });

  const ctx: HandlerContext = {
    io,
    store,
    rateLimiter,
    createRateLimiter,
    joinRateLimiter,
    joinFailureCost: options.joinFailureCost ?? RATE_LIMITS.JOIN_FAILURE_COST,
    presenceTimeoutMs: options.presenceTimeoutMs ?? TIMEOUTS.PRESENCE_TIMEOUT_MS,
    commitSlotTtlMs: options.commitSlotTtlMs ?? TIMEOUTS.COMMIT_SLOT_TTL_MS,
    roomTtlMs: options.roomTtlMs ?? DEFAULT_ROOM_TTL_MINUTES * 60_000,
    now: options.now ?? (() => Date.now()),
    activeSocketByMember: new Map(),
    observersByRoom: new Map(),
    roomLastActivity: new Map(),
    roomLocks: new Map(),
  };

  io.on("connection", (socket) => {
    registerSocketHandlers(ctx, socket as ProConnectSocket);
  });

  const sweepIntervalMs = options.sweepIntervalMs ?? TIMEOUTS.SWEEP_INTERVAL_MS;
  let sweepTimer: NodeJS.Timeout | null = null;
  let closed = false;

  const sweep = () => sweepRooms(ctx);

  const start = async (port: number): Promise<number> => {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        httpServer.off("listening", onListening);
        rejectListen(err);
      };
      const onListening = () => {
        httpServer.off("error", onError);
        resolveListen();
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(port);
    });

    if (sweepIntervalMs > 0) {
      sweepTimer = setInterval(() => {
        void sweep();
      }, sweepIntervalMs);
      sweepTimer.unref();
    }

    const address = httpServer.address();
    if (address && typeof address === "object") {
      return address.port;
    }
    return port;
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;

    if (sweepTimer !== null) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }

    io.disconnectSockets(true);

    await new Promise<void>((resolveClose) => {
      io.close(() => {
        resolveClose();
      });
    });

    ctx.activeSocketByMember.clear();
    ctx.observersByRoom.clear();
    ctx.roomLastActivity.clear();

    if (httpServer.listening) {
      await new Promise<void>((resolveClose, rejectClose) => {
        httpServer.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      });
    }
  };

  return {
    app,
    httpServer,
    io,
    store,
    start,
    close,
    sweep,
  };
}
