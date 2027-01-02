import http from "http";
import type {AddressInfo} from "net";

/** What the server does with one request. */
export type Reply =
  /** Accept the request, then drop the connection without an answer. */
  | "drop"
  | {
      status: number;
      body: string;
      /** Send only this many bytes of the body, then drop the connection. */
      cutAfter?: number;
      /** Milliseconds to wait before answering. */
      delay?: number;
    };

export interface SeenRequest {
  method: string;
  path: string;
  authorization?: string;
  body: string;
}

/** A regression that loops must fail the test, not exhaust the memory. */
const REQUEST_CAP = 12;

/**
 * Real HTTP server with one scripted handler per path. Requests are recorded
 * once their body has arrived completely, i.e. when a real API would act on
 * them. `attempt` starts at 1 and counts per path.
 */
export const startScriptedServer = async (
  routes: Record<string, (attempt: number, request: SeenRequest) => Reply>,
  port = 0
) => {
  const seen: SeenRequest[] = [];
  const at = (path: string) => seen.filter((request) => request.path === path);

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const path = req.url!.split("?")[0];
      const request = {
        method: req.method!,
        path,
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString(),
      };
      seen.push(request);

      const reply =
        seen.length > REQUEST_CAP || !routes[path]
          ? { status: 418, body: "{}" }
          : routes[path](at(path).length, request);

      if (reply === "drop") {
        req.socket.destroy();
        return;
      }
      if (reply.delay) {
        await new Promise((resolve) => setTimeout(resolve, reply.delay));
      }
      res.writeHead(reply.status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(reply.body),
      });
      if (reply.cutAfter === undefined) {
        res.end(reply.body);
      } else {
        res.write(reply.body.slice(0, reply.cutAfter), () =>
          setTimeout(() => req.socket.destroy(), 20)
        );
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const actualPort = (server.address() as AddressInfo).port;

  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    seen,
    at,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
};
