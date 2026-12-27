import crypto from "node:crypto";
import fs from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DEFAULT_STREAM_HIGH_WATER_MARK } from "../../../protocol/src/index.js";

/**
 * Computes the SHA-256 hex digest of an entire file via streaming.
 */
export async function sha256File(
  filePath: string,
  highWaterMark: number = DEFAULT_STREAM_HIGH_WATER_MARK,
): Promise<string> {
  const hash = crypto.createHash("sha256");
  const source = fs.createReadStream(filePath, { highWaterMark });
  const sink = new Writable({
    highWaterMark,
    write(chunk, _encoding, callback) {
      hash.update(chunk);
      callback();
    },
  });
  await pipeline(source, sink);
  return hash.digest("hex");
}

/**
 * Computes the SHA-256 hex digest of a byte range [offset, offset + length) in a file via streaming.
 */
export async function sha256Range(
  filePath: string,
  offset: number,
  length: number,
  highWaterMark: number = DEFAULT_STREAM_HIGH_WATER_MARK,
): Promise<string> {
  if (length <= 0) {
    return crypto.createHash("sha256").digest("hex");
  }
  const hash = crypto.createHash("sha256");
  const source = fs.createReadStream(filePath, {
    start: offset,
    end: offset + length - 1,
    highWaterMark,
  });
  const sink = new Writable({
    highWaterMark,
    write(chunk, _encoding, callback) {
      hash.update(chunk);
      callback();
    },
  });
  await pipeline(source, sink);
  return hash.digest("hex");
}

/**
 * Computes SHA-256 of a byte range from an already-open FileHandle without loading
 * the entire chunk into memory.
 */
export async function sha256FileHandleRange(
  handle: fs.promises.FileHandle,
  offset: number,
  length: number,
  highWaterMark: number = DEFAULT_STREAM_HIGH_WATER_MARK,
): Promise<string> {
  const hash = crypto.createHash("sha256");
  const buf = Buffer.allocUnsafe(Math.min(highWaterMark, Math.max(length, 1)));
  let remaining = length;
  let pos = offset;

  while (remaining > 0) {
    const toRead = Math.min(buf.byteLength, remaining);
    const { bytesRead } = await handle.read(buf, 0, toRead, pos);
    if (bytesRead === 0) {
      throw new Error(`Unexpected EOF while hashing at offset ${pos}`);
    }
    hash.update(buf.subarray(0, bytesRead));
    pos += bytesRead;
    remaining -= bytesRead;
  }

  return hash.digest("hex");
}
