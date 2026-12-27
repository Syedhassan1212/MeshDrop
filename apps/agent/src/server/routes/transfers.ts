import type http from "node:http";
import {
  isNonNegativeSafeInt,
  isValidSha256,
  ProtocolValidationError,
  validateFileName,
} from "../../../../../packages/protocol/src/index.js";
import type { AgentState } from "../agent-state.js";
import { HttpError, readJsonBody, sendJson, validatePeerAddress } from "../middleware/security.js";

const TRANSFER_ACTION_RE = /^\/api\/transfers\/([a-zA-Z0-9_-]{8,64})\/(accept|reject|pause|resume|cancel|peer-decision|peer-progress)$/;
const TRANSFER_GET_RE = /^\/api\/transfers\/([a-zA-Z0-9_-]{8,64})$/;

export async function handleTransferRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  state: AgentState,
): Promise<boolean> {
  if (req.method === "GET" && pathname === "/api/transfers") {
    sendJson(res, 200, { transfers: state.listTransfers() });
    return true;
  }

  if (req.method === "POST" && pathname === "/api/transfers") {
    const body = await readJsonBody<{
      uploadId?: unknown;
      peerId?: unknown;
      chunkSize?: unknown;
      concurrency?: unknown;
    }>(req);

    if (typeof body.uploadId !== "string" || body.uploadId.length === 0) {
      throw new HttpError(400, "INVALID_UPLOAD_ID", "Field 'uploadId' is required");
    }
    if (typeof body.peerId !== "string" || body.peerId.length === 0) {
      throw new HttpError(400, "INVALID_PEER_ID", "Field 'peerId' is required");
    }

    const chunkSize =
      typeof body.chunkSize === "number" && Number.isInteger(body.chunkSize) && body.chunkSize > 0
        ? body.chunkSize
        : undefined;
    const concurrency =
      typeof body.concurrency === "number" &&
      Number.isInteger(body.concurrency) &&
      body.concurrency >= 1 &&
      body.concurrency <= 16
        ? body.concurrency
        : undefined;

    const transfer = await state.initiateTransfer({
      uploadId: body.uploadId,
      peerId: body.peerId,
      ...(chunkSize !== undefined ? { chunkSize } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
    });
    sendJson(res, 201, { transfer });
    return true;
  }

  // Peer-to-peer incoming transfer request
  if (req.method === "POST" && pathname === "/api/transfers/incoming") {
    const body = await readJsonBody<{
      transferId?: unknown;
      fileName?: unknown;
      fileSize?: unknown;
      sha256?: unknown;
      chunkSize?: unknown;
      totalChunks?: unknown;
      sourceDevice?: {
        id?: unknown;
        name?: unknown;
        host?: unknown;
        httpPort?: unknown;
      };
    }>(req);

    if (typeof body.transferId !== "string" || !/^[a-zA-Z0-9_-]{8,64}$/.test(body.transferId)) {
      throw new HttpError(400, "INVALID_TRANSFER_ID", "Invalid transferId");
    }
    let safeName: string;
    try {
      safeName = validateFileName(body.fileName);
    } catch (err) {
      throw new HttpError(
        400,
        err instanceof ProtocolValidationError ? err.code : "INVALID_PATH",
        err instanceof Error ? err.message : "Invalid fileName",
      );
    }
    if (!isNonNegativeSafeInt(body.fileSize)) {
      throw new HttpError(400, "INVALID_METADATA", "Invalid fileSize");
    }
    if (!isValidSha256(body.sha256)) {
      throw new HttpError(400, "INVALID_METADATA", "Invalid sha256");
    }
    if (!isNonNegativeSafeInt(body.chunkSize) || body.chunkSize === 0) {
      throw new HttpError(400, "INVALID_METADATA", "Invalid chunkSize");
    }
    if (!isNonNegativeSafeInt(body.totalChunks)) {
      throw new HttpError(400, "INVALID_METADATA", "Invalid totalChunks");
    }
    if (!body.sourceDevice || typeof body.sourceDevice.id !== "string" || typeof body.sourceDevice.name !== "string") {
      throw new HttpError(400, "INVALID_SOURCE", "Invalid sourceDevice metadata");
    }
    const addr = validatePeerAddress(body.sourceDevice.host, body.sourceDevice.httpPort);

    const transfer = state.registerIncomingTransfer({
      transferId: body.transferId,
      fileName: safeName,
      fileSize: body.fileSize,
      sha256: body.sha256,
      chunkSize: body.chunkSize,
      totalChunks: body.totalChunks,
      sourceDevice: {
        id: body.sourceDevice.id,
        name: body.sourceDevice.name,
        host: addr.host,
        httpPort: addr.port,
      },
    });
    sendJson(res, 201, { transfer });
    return true;
  }

  const getMatch = TRANSFER_GET_RE.exec(pathname);
  if (req.method === "GET" && getMatch) {
    const id = getMatch[1]!;
    const tr = state.getTransfer(id);
    if (!tr) throw new HttpError(404, "TRANSFER_NOT_FOUND", `Transfer '${id}' not found`);
    sendJson(res, 200, { transfer: state.toPublicTransfer(tr) });
    return true;
  }

  const actionMatch = TRANSFER_ACTION_RE.exec(pathname);
  if (req.method === "POST" && actionMatch) {
    const id = actionMatch[1]!;
    const action = actionMatch[2]!;

    switch (action) {
      case "accept": {
        const transfer = await state.acceptIncomingTransfer(id);
        sendJson(res, 200, { transfer });
        return true;
      }
      case "reject": {
        const body = await readJsonBody<{ reason?: unknown }>(req);
        const reason = typeof body.reason === "string" ? body.reason : "Rejected by user";
        const transfer = await state.rejectIncomingTransfer(id, reason);
        sendJson(res, 200, { transfer });
        return true;
      }
      case "pause": {
        const transfer = state.pauseTransfer(id);
        sendJson(res, 200, { transfer });
        return true;
      }
      case "resume": {
        const transfer = state.resumeTransfer(id);
        sendJson(res, 200, { transfer });
        return true;
      }
      case "cancel": {
        const transfer = state.cancelTransfer(id);
        sendJson(res, 200, { transfer });
        return true;
      }
      case "peer-decision": {
        const body = await readJsonBody<{
          decision?: unknown;
          receiverTcpPort?: unknown;
          reason?: unknown;
        }>(req);
        if (body.decision !== "accept" && body.decision !== "reject") {
          throw new HttpError(400, "INVALID_DECISION", "decision must be 'accept' or 'reject'");
        }
        const tcpPort =
          typeof body.receiverTcpPort === "number" &&
          Number.isInteger(body.receiverTcpPort) &&
          body.receiverTcpPort >= 1 &&
          body.receiverTcpPort <= 65535
            ? body.receiverTcpPort
            : undefined;
        const reason = typeof body.reason === "string" ? body.reason : undefined;
        const transfer = state.handlePeerDecision(id, body.decision, tcpPort, reason);
        sendJson(res, 200, { transfer });
        return true;
      }
      case "peer-progress": {
        const body = await readJsonBody<{
          status?: string;
          bytesTransferred?: number;
          completedChunks?: number;
          progressPct?: number;
          throughputMBps?: number;
          verified?: boolean;
          error?: string;
        }>(req);
        state.handlePeerProgress(id, body as Parameters<AgentState["handlePeerProgress"]>[1]);
        sendJson(res, 200, { ok: true });
        return true;
      }
    }
  }

  return false;
}
