import type http from "node:http";
import type net from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type { WsEvent, WsEventType } from "../../../../packages/shared/src/index.js";
import { isAllowedHostHeader, isAllowedOrigin } from "./middleware/security.js";

/**
 * Lightweight WebSocket hub for small control-plane events only.
 * Never send file chunks or unbounded high-frequency events through this socket.
 */
export class WsHub {
  private readonly wss: WebSocketServer;

  constructor() {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  }

  public handleUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): void {
    const reqUrl = new URL(req.url ?? "/", "http://localhost");
    if (reqUrl.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    if (
      !isAllowedHostHeader(req.headers.host) ||
      !isAllowedOrigin(req.headers.origin, req.headers.host)
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit("connection", ws, req);
    });
  }

  public broadcast(type: WsEventType, payload: unknown): void {
    if (this.wss.clients.size === 0) return;
    const event: WsEvent = {
      type,
      ts: new Date().toISOString(),
      payload,
    };
    const encoded = JSON.stringify(event);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        // Skip slow clients rather than buffering unbounded events in memory.
        if (client.bufferedAmount > 1024 * 1024) continue;
        client.send(encoded);
      }
    }
  }

  public close(): Promise<void> {
    for (const client of this.wss.clients) {
      client.close(1001, "Server shutting down");
    }
    return new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
