import { loadConfig } from "./config.js";
import { createProConnectServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const server = createProConnectServer({
    corsOrigin: config.corsOrigin,
    roomTtlMs: config.roomTtlMinutes * 60_000,
  });

  const port = await server.start(config.port);
  console.log(`ProConnect server listening on port ${port}`);

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down gracefully...`);

    const forceTimer = setTimeout(() => {
      console.error("Forced shutdown after timeout.");
      process.exit(1);
    }, 5_000);
    forceTimer.unref();

    server
      .close()
      .then(() => {
        clearTimeout(forceTimer);
        console.log("ProConnect server stopped.");
        process.exit(0);
      })
      .catch((err) => {
        console.error("Error during shutdown:", err);
        process.exit(1);
      });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("Failed to start ProConnect server:", err);
  process.exit(1);
});
