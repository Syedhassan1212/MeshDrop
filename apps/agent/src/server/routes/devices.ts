import type http from "node:http";
import type { AgentState } from "../agent-state.js";
import { HttpError, readJsonBody, sendJson } from "../middleware/security.js";

export async function handleDeviceRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  state: AgentState,
): Promise<boolean> {
  if (req.method === "GET" && pathname === "/api/devices") {
    sendJson(res, 200, {
      local: state.getLocalDeviceInfo(),
      devices: state.listPeers(),
    });
    return true;
  }

  if (req.method === "POST" && pathname === "/api/devices/connect") {
    const body = await readJsonBody<{ host?: unknown; port?: unknown }>(req);
    const peer = await state.connectPeer(body.host, body.port);
    sendJson(res, 200, { device: peer });
    return true;
  }

  if (req.method === "POST" && pathname === "/api/pair") {
    const body = await readJsonBody<{ deviceId?: unknown }>(req);
    if (typeof body.deviceId !== "string" || body.deviceId.length === 0) {
      throw new HttpError(400, "INVALID_DEVICE_ID", "Field 'deviceId' is required");
    }
    const peer = state.pairPeer(body.deviceId);
    sendJson(res, 200, { device: peer });
    return true;
  }

  return false;
}
