import "dotenv/config";
import express from "express";
import { handleEvent } from "./engine.js";

export function createApp() {
  const app = express();

  app.use(express.json({ limit: "2mb" }));

  app.get("/health", (req, res) => {
    res.status(200).json({ status: "ok" });
  });

  app.post("/decide", async (req, res) => {
    const result = await handleEvent(req.body);
    res.status(result.status).json(result.body);
  });

  // Global Express 5 error middleware (handles malformed JSON, etc.)
  app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
      return res.status(400).json({ error: "MALFORMED_JSON" });
    }
    console.error("Unhandled error:", err);
    return res.status(500).json({ error: "INTERNAL_ERROR" });
  });

  return app;
}

const isMain =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop());

if (isMain) {
  const app = createApp();
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, "0.0.0.0", () => {
    console.log(`Night Watch listening on port ${port}`);
  });
}
