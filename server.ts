// server.ts
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";

const INTERNAL_PORT = 8080;
const BIN_PATH = join(process.cwd(), "bin", "server");

let proc: ReturnType<typeof Bun.spawn> | null = null;
let readyPromise: Promise<void> | null = null;

function ensureServerRunning() {
  if (readyPromise) return readyPromise;

  readyPromise = (async () => {
    if (!existsSync(BIN_PATH)) {
      throw new Error(`Binary not found at ${BIN_PATH}`);
    }

    // Ensure executable permissions in Vercel's read-only filesystem
    try {
      chmodSync(BIN_PATH, 0o755);
    } catch {
      // Ignore if already executable on read-only layer
    }

    proc = Bun.spawn([BIN_PATH], {
      env: { ...process.env, PORT: String(INTERNAL_PORT) },
      stdout: "inherit",
      stderr: "inherit",
    });

    // Wait for the binary's HTTP server to accept connections (up to 3s)
    for (let i = 0; i < 60; i++) {
      try {
        await fetch(`http://127.0.0.1:${INTERNAL_PORT}/`);
        return;
      } catch {
        await Bun.sleep(50);
      }
    }
    throw new Error("Timed out waiting for custom binary to start");
  })();

  return readyPromise;
}

Bun.serve({
  async fetch(req) {
    await ensureServerRunning();

    const url = new URL(req.url);
    const targetUrl = `http://127.0.0.1:${INTERNAL_PORT}${url.pathname}${url.search}`;

    // Forward headers, method, and body to your binary
    const headers = new Headers(req.headers);
    headers.set("x-forwarded-host", url.host);

    return fetch(targetUrl, {
      method: req.method,
      headers,
      body: req.body,
      redirect: "manual",
    });
  },
});
