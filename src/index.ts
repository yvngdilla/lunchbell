#!/usr/bin/env node
/**
 * Entry point. Two transports:
 *   stdio (default) — local dev and MCP Inspector
 *   http            — the deployed server the scheduled task and desktop hit
 *
 * Pick with LUNCHBELL_TRANSPORT=stdio|http, or `--http`.
 */

import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { openDb } from "./db.js";
import { buildAdapter, createServer } from "./server.js";

const MAX_BODY_BYTES = 1_000_000;

async function main() {
  const wantsHttp =
    process.argv.includes("--http") || (process.env.LUNCHBELL_TRANSPORT ?? "stdio") === "http";
  if (wantsHttp) await runHttp();
  else await runStdio();
}

async function runStdio() {
  const { server } = createServer({ actor: "stdio_client" });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout is the protocol channel — anything logged there corrupts it.
  console.error("Lunch Bell MCP running on stdio.");
}

async function runHttp() {
  const port = Number(process.env.PORT ?? 3000);
  const expectedToken = process.env.LUNCHBELL_BEARER_TOKEN;
  if (!expectedToken) {
    console.error(
      "Refusing to start: LUNCHBELL_BEARER_TOKEN is not set. The queue holds group-order links that let anyone spend on the company card — the HTTP endpoint must not be open.",
    );
    process.exit(1);
  }

  // One DB handle and adapter for the process; a fresh MCP server per request
  // keeps the stateless transport free of cross-request id collisions.
  const db = openDb();
  const adapter = buildAdapter(db);

  const http = createHttpServer((req, res) => {
    void handle(req, res).catch((err) => {
      console.error("Unhandled request error:", err);
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.url === "/health") {
      return sendJson(res, 200, { status: "ok", transport: "http", adapter: adapter.name });
    }
    if (req.url !== "/mcp") return sendJson(res, 404, { error: "not_found" });

    if (!isAuthorized(req, expectedToken!)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="lunchbell"');
      return sendJson(res, 401, { error: "unauthorized" });
    }

    if (req.method !== "POST") {
      // Stateless mode has no server-initiated stream to attach to.
      return sendJson(res, 405, { error: "method_not_allowed", allow: "POST" });
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, 400, {
        error: "invalid_body",
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    const { server } = createServer({ db, adapter, actor: "http_client" });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  http.listen(port, () => {
    console.error(`Lunch Bell MCP listening on :${port} (POST /mcp, bearer auth required).`);
  });
}

/** Constant-time-ish bearer comparison — avoids leaking the token via timing. */
function isAuthorized(req: IncomingMessage, expected: string): boolean {
  const header = req.headers.authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return false;
  const provided = match[1].trim();
  if (provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Body is not valid JSON."));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
