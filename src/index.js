import app from "./app.js";
import { config } from "./config.js";
import { startCleanupJob } from "./jobs/cleanup.js";

const server = app.listen(config.PORT, () => {
  console.log(`Backend running at http://localhost:${config.PORT}`);
});

const cleanupJob = startCleanupJob({ enabled: config.ENABLE_CLEANUP_JOB });

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${config.PORT} is already in use.`);
  } else {
    console.error("Server error:", err);
  }
});

const handleShutdown = () => {
  cleanupJob.stop();
  server.close(() => {
    process.exit(0);
  });
};

process.on("SIGTERM", handleShutdown);
process.on("SIGINT", handleShutdown);

export default app;
