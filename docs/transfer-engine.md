# MeshDrop Transfer Engine

## Default parameters

| Parameter | Default | Notes |
| --- | --- | --- |
| Chunk size | `8 MiB` | Starting experimental value |
| Initial concurrency | `1` worker | Bounded worker pool |
| Max benchmark concurrency | `16` workers | Tested in Phase 3 |
| Stream `highWaterMark` | `64 KiB` | Per-stream buffer threshold |
| Max retries per chunk | `3` | Bounded retries in `ChunkQueue` |

## Streaming and bounded memory

- Source files are never read completely into memory. Hashing (`sha256File`, `sha256Range`) and socket writes use `fs.createReadStream` + `stream.pipeline()` with explicit `highWaterMark`.
- On the receiver, `FrameReader.consumeExactBytes` pauses the socket while awaiting async disk writes, applying backpressure to TCP receive buffers.
- **Important distinction**: Node.js `highWaterMark` is a *per-stream* advisory buffering threshold — **not** a global process memory cap. Total memory scales with `concurrency * (socket + stream + write buffers)`. Bounding the worker pool size is what keeps aggregate in-flight memory bounded.

## Chunk scheduling and retries

`ChunkQueue` (`packages/transfer/src/scheduler/queue.ts`) is the single shared queue of pending chunk indexes. Because JavaScript executes synchronous turns atomically, `next()`, `markCompleted()`, and `markFailed()` avoid lock contention and race conditions across workers.

If a chunk fails (network drop, `CHECKSUM_MISMATCH`, error ACK), it is re-enqueued until `attempts > maxRetries`, at which point a fatal error halts all workers cleanly.

## Persistence and resume recovery

For `chunked` transfers, receiver state lives under `<destinationDir>/.meshdrop/`:
- `<transferId>.part`: temporary destination file receiving positional non-overlapping writes.
- `<transferId>.meshdrop.json`: persisted manifest mapping each completed chunk index to its verified SHA-256 digest.

Safety invariants:
1. A chunk is **never** marked complete in the manifest until all its bytes are written and its SHA-256 digest matches `CHUNK_META.sha256`.
2. Manifest writes are **atomic** (write `.tmp`, `fsync`, `rename`) and serialized per transfer through a promise chain.
3. On resume, `reconcileManifestWithTempFile` checks that the `.part` file exists, that every persisted chunk range fits inside the file, and re-hashes each persisted chunk on disk. Any missing or corrupted chunk is dropped from `completedChunks` and re-transferred.
4. Before promoting `<transferId>.part` to the final destination filename, the receiver re-hashes the entire assembled file and compares it against both `TRANSFER_INIT.fileSha256` and `TRANSFER_COMPLETE.fileSha256`.
5. Duplicate chunks received on the wire are drained safely and answered with `CHUNK_ACK (status: "duplicate")` without overwriting verified bytes.
