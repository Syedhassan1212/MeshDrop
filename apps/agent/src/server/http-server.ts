import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import type { AgentState } from "./agent-state.js";
import {
  HttpError,
  isAllowedHostHeader,
  isAllowedOrigin,
  sendJson,
} from "./middleware/security.js";
import { handleDeviceRoutes } from "./routes/devices.js";
import { handleDirectRoutes } from "./routes/direct.js";
import { handleSpeedtestRoutes } from "./routes/speedtest.js";
import { handleTransferRoutes } from "./routes/transfers.js";
import { handleUploadRoute } from "./routes/uploads.js";
import { WsHub } from "./websocket.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

export interface HttpAgentServerOptions {
  state: AgentState;
  dashboardDistDir: string;
}

export class HttpAgentServer {
  private readonly state: AgentState;
  private readonly dashboardDistDir: string;
  private readonly wsHub = new WsHub();
  private server: http.Server | null = null;

  constructor(options: HttpAgentServerOptions) {
    this.state = options.state;
    this.dashboardDistDir = path.resolve(options.dashboardDistDir);
    this.state.setBroadcaster((type, payload) => this.wsHub.broadcast(type, payload));
  }

  public getPort(): number {
    return this.state.httpPort;
  }

  public async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        if (err instanceof HttpError) {
          sendJson(res, err.statusCode, { error: err.code, message: err.message });
          return;
        }
        this.state.logger.error("http_request_error", {
          error: err instanceof Error ? err.message : String(err),
          url: req.url,
        });
        if (!res.headersSent) {
          sendJson(res, 500, { error: "INTERNAL_ERROR", message: "Internal server error" });
        }
      });
    });

    this.server.on("connection", (socket) => {
      socket.setNoDelay(true);
    });
    this.server.keepAliveTimeout = 60_000;

    this.server.on("upgrade", (req, socket, head) => {
      this.wsHub.handleUpgrade(req, socket as import("node:net").Socket, head);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.state.httpPort, this.state.host, () => {
        this.server!.removeListener("error", reject);
        const addr = this.server!.address();
        if (addr && typeof addr === "object") {
          this.state.httpPort = addr.port;
        }
        resolve();
      });
    });

    this.state.logger.info("http_server_listening", {
      host: this.state.host,
      httpPort: this.state.httpPort,
      tcpPort: this.state.getTcpPort(),
    });
  }

  public async stop(): Promise<void> {
    await this.wsHub.close();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!isAllowedHostHeader(req.headers.host)) {
      throw new HttpError(403, "INVALID_HOST_HEADER", "Host header rejected");
    }

    const reqUrl = new URL(req.url ?? "/", "http://localhost");
    const pathname = reqUrl.pathname;

    if (pathname.startsWith("/api/")) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        if (!isAllowedOrigin(req.headers.origin, req.headers.host)) {
          throw new HttpError(403, "INVALID_ORIGIN", "Cross-origin API mutation rejected");
        }
      }

      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          status: "ok",
          ...this.state.getLocalDeviceInfo(),
        });
        return;
      }

      if (await handleDeviceRoutes(req, res, pathname, this.state)) return;
      if (await handleDirectRoutes(req, res, pathname, this.state, reqUrl)) return;
      if (await handleSpeedtestRoutes(req, res, pathname, reqUrl, this.state)) return;
      if (await handleUploadRoute(req, res, pathname, this.state)) return;
      if (await handleTransferRoutes(req, res, pathname, this.state)) return;

      throw new HttpError(404, "NOT_FOUND", `Unknown API endpoint: ${req.method} ${pathname}`);
    }

    await this.serveStatic(req, res, pathname);
  }

  private async serveStatic(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") {
      throw new HttpError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
    }

    if (!fs.existsSync(this.dashboardDistDir)) {
      const body = "MeshDrop dashboard not built yet. Run: npm run build:dashboard\n";
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }

    const realBase = await fsp.realpath(this.dashboardDistDir);
    const decodedPath = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
    const candidate = path.resolve(realBase, "." + decodedPath);

    if (!candidate.startsWith(realBase + path.sep) && candidate !== path.join(realBase, "index.html")) {
      throw new HttpError(403, "FORBIDDEN", "Invalid asset path");
    }

    let targetPath = candidate;
    try {
      const st = await fsp.stat(targetPath);
      if (st.isDirectory()) {
        targetPath = path.join(realBase, "index.html");
      }
    } catch {
      // SPA fallback for client-side routes
      targetPath = path.join(realBase, "index.html");
    }

    const ext = path.extname(targetPath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const data = await fsp.readFile(targetPath);

    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": data.byteLength,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=3600",
    });
    if (req.method === "HEAD") {
      res.end();
    } else {
      res.end(data);
    }
  }
}
