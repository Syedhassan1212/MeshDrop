import { useEffect, useState } from "react";
import type { WsEvent } from "../types";

export function useAgentEvents(onEvent: (event: WsEvent) => void): boolean {
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;

    const connect = () => {
      if (!active) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const url = `${protocol}//${window.location.host}/ws`;
      ws = new WebSocket(url);

      ws.onopen = () => {
        if (active) setConnected(true);
      };

      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as WsEvent;
          onEvent(parsed);
        } catch {
          // Ignore malformed event payloads
        }
      };

      ws.onclose = () => {
        if (!active) return;
        setConnected(false);
        retryTimer = window.setTimeout(connect, 2000);
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();

    return () => {
      active = false;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, [onEvent]);

  return connected;
}
