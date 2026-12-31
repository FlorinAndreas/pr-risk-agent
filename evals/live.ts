import { runLiveEval } from "./liveRunner.js";

runLiveEval({ env: process.env })
  .then((code) => {
    process.exit(code);
  })
  .catch((err: unknown) => {
    console.error("Live eval runner error:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
