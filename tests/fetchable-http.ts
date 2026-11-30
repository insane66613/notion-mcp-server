import type { HttpHandle } from "../src/server/http.js";

// Windows may assign PORT=0 a port forbidden by WHATWG Fetch (e.g. 1719).
// Retry only that client-side rejection; propagate all other startup failures.
export async function startFetchableHttp(
  start: () => Promise<HttpHandle>,
  probe: typeof fetch = fetch,
): Promise<HttpHandle> {
  for (let attempt = 0; attempt < 16; attempt++) {
    const handle = await start();
    try {
      const response = await probe(`http://127.0.0.1:${handle.port}/health`);
      await response.body?.cancel();
      return handle;
    } catch (error) {
      await handle.close();
      if (!(error instanceof TypeError &&
        error.cause instanceof Error && error.cause.message === "bad port")) {
        throw error;
      }
    }
  }
  throw new Error("Could not bind a Fetch-compatible test port after 16 attempts");
}
