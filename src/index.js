import app from "./app.js";
import { config } from "./config.js";
import { startCleanupJob } from "./jobs/cleanup.js";
import { startWorkers } from "./jobs/workers.js";

const server = app.listen(config.PORT, () => {
  console.log(`Backend running at http://localhost:${config.PORT}`);
});

const cleanupJob = startCleanupJob({ enabled: config.ENABLE_CLEANUP_JOB });
const workers = startWorkers({ enabled: config.ENABLE_WORKERS });

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${config.PORT} is already in use.`);
  } else {
    console.error("Server error:", err);
  }
});

const handleShutdown = () => {
  cleanupJob.stop();
  workers.stop();
  const forceTimer = setTimeout(() => {
    console.error("Forced shutdown after timeout");
    process.exit(1);
  }, 10_000);
  forceTimer.unref?.();
  server.close(() => {
    clearTimeout(forceTimer);
    process.exit(0);
  });
};

process.on("SIGTERM", handleShutdown);
process.on("SIGINT", handleShutdown);

export default app;
