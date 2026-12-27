# MeshDrop Transfer Protocol (v1)

## Framing

Control messages and binary file data are cleanly separated:

- **Control frames**: `[4-byte big-endian uint32 length][UTF-8 JSON payload]`.
  - `length` must be `> 0` and `<= 1 MiB` (`MAX_CONTROL_MESSAGE_BYTES`).
  - Every JSON object must include `"v": 1`, `"type"`, and `"transferId"`.
- **Binary payload**: Immediately follows a `CHUNK_META` control frame on the same TCP socket. The receiver consumes *exactly* `meta.length` bytes before returning to control-frame mode (`FrameReader.consumeExactBytes`).

## Connection roles

1. **Control connection** (1 per transfer):
   - Opens with `TRANSFER_INIT`.
   - Receiver replies `TRANSFER_ACCEPT` (with `resumed` and verified `completedChunks`) or `TRANSFER_REJECT`.
   - In `mode: "stream"`, the single `CHUNK_META` + raw bytes + `CHUNK_ACK` travel over this connection.
   - Sender finishes with `TRANSFER_COMPLETE`; receiver verifies the full assembled file and replies `TRANSFER_VERIFIED`.
   - Either peer may send `TRANSFER_CANCEL` or `TRANSFER_ERROR`.
2. **Data worker connections** (1..N in `mode: "chunked"`):
   - Each worker opens a persistent TCP socket and loops: `CHUNK_META` -> raw bytes -> `CHUNK_ACK`.
   - A broken worker socket only affects its in-flight chunk; the worker closes the socket, re-queues the chunk, and reconnects on the next task.

## Message types

| Message | Direction | Key fields |
| --- | --- | --- |
| `TRANSFER_INIT` | sender -> receiver | `fileName`, `fileSize`, `fileSha256`, `mode`, `chunkSize`, `totalChunks`, `concurrency` |
| `TRANSFER_ACCEPT` | receiver -> sender | `resumed`, `completedChunks[]`, `acceptedChunkSize` |
| `TRANSFER_REJECT` | receiver -> sender | `code`, `message` |
| `CHUNK_META` | sender -> receiver | `chunkIndex`, `offset`, `length`, `sha256` |
| `CHUNK_ACK` | receiver -> sender | `chunkIndex`, `status` (`ok \| duplicate \| error`), `code?`, `message?` |
| `TRANSFER_COMPLETE` | sender -> receiver | `fileSha256` |
| `TRANSFER_VERIFIED` | receiver -> sender | `ok`, `actualSha256`, `bytesReceived`, `durationMs`, `error?` |
| `TRANSFER_ERROR` | bidirectional | `code`, `message`, `fatal` |
| `TRANSFER_CANCEL` | bidirectional | `reason` |

## Chunk placement

Every chunk's exact destination byte range is computed deterministically:

```text
offset = chunkIndex * chunkSize
length = min(chunkSize, fileSize - offset)
```

The receiver rejects any `CHUNK_META` whose `offset` or `length` deviates from this formula. Because chunks are non-overlapping, concurrent workers safely write to the same `.part` file handle using positional writes (`fh.write(buf, ..., pos)`).
