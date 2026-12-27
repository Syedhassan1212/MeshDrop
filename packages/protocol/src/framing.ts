import type net from "node:net";
import { MAX_CONTROL_MESSAGE_BYTES, type ControlMessage } from "./messages.js";
import { ProtocolValidationError, validateControlMessage } from "./validation.js";

const HEADER_BYTES = 4;

/**
 * Encodes a control message as [4-byte BE uint32 length][UTF-8 JSON payload].
 */
export function encodeMessage(msg: ControlMessage): Buffer {
  const json = JSON.stringify(msg);
  const payload = Buffer.from(json, "utf8");
  if (payload.byteLength > MAX_CONTROL_MESSAGE_BYTES) {
    throw new ProtocolValidationError(
      "INVALID_MESSAGE",
      `Control message exceeds ${MAX_CONTROL_MESSAGE_BYTES} bytes`,
    );
  }
  const frame = Buffer.allocUnsafe(HEADER_BYTES + payload.byteLength);
  frame.writeUInt32BE(payload.byteLength, 0);
  payload.copy(frame, HEADER_BYTES);
  return frame;
}

/**
 * Writes a control message to a socket, honoring backpressure ('drain').
 */
export async function sendMessage(socket: net.Socket, msg: ControlMessage): Promise<void> {
  if (socket.destroyed || !socket.writable) {
    throw new Error("Socket is not writable");
  }
  const frame = encodeMessage(msg);
  await new Promise<void>((resolve, reject) => {
    const ok = socket.write(frame, (err) => {
      if (err) reject(err);
      else resolve();
    });
    if (!ok) {
      socket.once("error", reject);
      socket.once("drain", () => {
        socket.removeListener("error", reject);
      });
    }
  });
}

/**
 * Reads length-prefixed JSON control frames from a TCP socket without losing
 * trailing bytes that belong to subsequent raw binary streams.
 *
 * Usage:
 *   const reader = new FrameReader(socket);
 *   const meta = await reader.readMessage();
 *   const leftover = reader.detach(); // prepend before streaming raw bytes
 */
export class FrameReader {
  private readonly socket: net.Socket;
  private readonly maxMessageBytes: number;
  private buffers: Buffer[] = [];
  private bufferedLength = 0;
  private ended = false;
  private detached = false;
  private error: Error | null = null;
  private waiter: { resolve: () => void; reject: (err: Error) => void } | null = null;

  private readonly onData: (chunk: Buffer) => void;
  private readonly onEnd: () => void;
  private readonly onClose: () => void;
  private readonly onError: (err: Error) => void;

  constructor(socket: net.Socket, maxMessageBytes: number = MAX_CONTROL_MESSAGE_BYTES) {
    this.socket = socket;
    this.maxMessageBytes = maxMessageBytes;

    this.onData = (chunk: Buffer) => {
      this.buffers.push(chunk);
      this.bufferedLength += chunk.byteLength;
      if (this.bufferedLength > this.maxMessageBytes + HEADER_BYTES && !this.waiter) {
        // Pause socket to prevent unbounded buffering when nobody is actively consuming frames.
        this.socket.pause();
      }
      this.notify();
    };
    this.onEnd = () => {
      this.ended = true;
      this.notify();
    };
    this.onClose = () => {
      this.ended = true;
      this.notify();
    };
    this.onError = (err: Error) => {
      this.error = err;
      this.notify();
    };

    socket.on("data", this.onData);
    socket.on("end", this.onEnd);
    socket.on("close", this.onClose);
    socket.on("error", this.onError);
  }

  private notify(): void {
    const w = this.waiter;
    if (!w) return;
    this.waiter = null;
    w.resolve();
  }

  private waitForData(): Promise<void> {
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.socket.resume();
    });
  }

  private consume(n: number): Buffer {
    const out = Buffer.allocUnsafe(n);
    let copied = 0;
    while (copied < n) {
      const head = this.buffers[0];
      if (!head) break;
      const needed = n - copied;
      if (head.byteLength <= needed) {
        head.copy(out, copied);
        copied += head.byteLength;
        this.buffers.shift();
      } else {
        head.copy(out, copied, 0, needed);
        this.buffers[0] = head.subarray(needed);
        copied += needed;
      }
    }
    this.bufferedLength -= copied;
    return out;
  }

  public async readMessage(): Promise<ControlMessage> {
    if (this.detached) {
      throw new Error("FrameReader has been detached");
    }

    while (this.bufferedLength < HEADER_BYTES) {
      if (this.error) throw this.error;
      if (this.ended) {
        throw new Error("Connection closed before frame header was received");
      }
      await this.waitForData();
    }

    // Peek 4-byte length header
    const header = this.consume(HEADER_BYTES);
    const payloadLength = header.readUInt32BE(0);
    if (payloadLength === 0 || payloadLength > this.maxMessageBytes) {
      throw new ProtocolValidationError(
        "INVALID_MESSAGE",
        `Invalid control frame length: ${payloadLength}`,
      );
    }

    while (this.bufferedLength < payloadLength) {
      if (this.error) throw this.error;
      if (this.ended) {
        throw new Error("Connection closed before frame payload was received");
      }
      await this.waitForData();
    }

    const payload = this.consume(payloadLength);
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload.toString("utf8"));
    } catch {
      throw new ProtocolValidationError("INVALID_MESSAGE", "Control frame payload is not valid JSON");
    }

    return validateControlMessage(parsed);
  }

  /**
   * Detaches socket listeners and returns any already-buffered trailing bytes.
   * Pauses the socket so callers can safely attach a pipeline without losing data.
   */
  public detach(): Buffer {
    if (this.detached) return Buffer.alloc(0);
    this.detached = true;
    this.socket.pause();
    this.socket.removeListener("data", this.onData);
    this.socket.removeListener("end", this.onEnd);
    this.socket.removeListener("close", this.onClose);
    this.socket.removeListener("error", this.onError);

    if (this.bufferedLength === 0) return Buffer.alloc(0);
    const leftover = Buffer.concat(this.buffers, this.bufferedLength);
    this.buffers = [];
    this.bufferedLength = 0;
    return leftover;
  }

  /**
   * Reads up to `exactBytes` from the socket (starting with already buffered bytes),
   * passing each chunk through `onChunk` synchronously. Handles backpressure by pausing
   * the socket if `onChunk` returns a Promise.
   */
  public async consumeExactBytes(
    exactBytes: number,
    onChunk: (chunk: Buffer) => void | Promise<void>,
  ): Promise<void> {
    if (this.detached) {
      throw new Error("FrameReader has been detached");
    }
    let remaining = exactBytes;

    while (remaining > 0) {
      if (this.bufferedLength === 0) {
        if (this.error) throw this.error;
        if (this.ended) {
          throw new Error(`Connection closed with ${remaining} bytes remaining`);
        }
        await this.waitForData();
        continue;
      }

      const toTake = Math.min(remaining, this.bufferedLength);
      const buf = this.consume(toTake);
      remaining -= buf.byteLength;

      // Pause while awaiting downstream write/hash so socket buffering stays bounded.
      const maybePromise = onChunk(buf);
      if (maybePromise) {
        this.socket.pause();
        await maybePromise;
        if (remaining > 0) this.socket.resume();
      }
    }
  }
}
