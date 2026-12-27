# MeshDrop Architecture

MeshDrop is a **modular monolith** in TypeScript with zero runtime dependencies.

## Package boundaries

- `packages/protocol`: Wire protocol definitions (`PROTOCOL_VERSION = 1`), length-prefixed framing (`FrameReader` / `sendMessage`), strict runtime validation, and destination path safety (`validateFileName`, `resolveSafeDestination`). Has no dependency on transfer orchestration.
- `packages/transfer`: Streaming SHA-256 integrity (`integrity/hash.ts`), atomic manifest persistence and recovery reconciliation (`persistence/manifest.ts`), bounded pending-chunk queue (`scheduler/queue.ts`), `MeshDropReceiver` (`receiver/server.ts`), `sendFile` (`sender/client.ts`), and structured JSON logging (`logger.ts`).
- `apps/agent`: Thin CLI wrapping the transfer engine into `receive`, `send`, and `benchmark` subcommands.

This layout allows future clients (React dashboard, Windows/Linux agents, Android companion) to talk to the same protocol and transfer core without rewriting the engine.

## Security posture (current prototype vs. next phase)

### Implemented now
- All incoming control messages are strictly validated (`validateControlMessage`) against protocol version, types, integer bounds, SHA-256 hex format, and transfer mode.
- Filenames are restricted to a single safe segment (`validateFileName`) rejecting `/`, `\`, `..`, Windows drive prefixes, null bytes, and control characters.
- Destination paths are resolved strictly inside the configured `destinationDir` using `fs.realpathSync` (`resolveSafeDestination`).
- Chunk writes validate `chunkIndex`, `offset`, and `length` against `computeChunkRange(fileSize, chunkSize, chunkIndex)` so a peer cannot write out of bounds or overwrite another chunk.
- Control frames enforce a 1 MiB cap (`MAX_CONTROL_MESSAGE_BYTES`).

### Next security phase (not yet implemented)
1. **TLS 1.3 transport**: Wrap TCP sockets with `node:tls` (`minVersion: "TLSv1.3"`), eliminating plaintext sniffing and tampering on shared LANs.
2. **Ed25519 device identities**: Each peer generates a long-term Ed25519 keypair stored in OS keychain/protected config; device ID = SHA-256 fingerprint of the public key.
3. **Device pairing**: Short-llso can you add things like upload speed when uploading and downloading or test the speed between two devicesived out-of-band pairing token / QR / numeric verification code binds peer public keys into a local trust store (TOFU + explicit user confirmation).
4. **Authenticated peer sessions**: Mutual TLS (mTLS) or signed handshake challenge binds the TLS session to verified Ed25519 peer identities.
5. **Explicit transfer acceptance**: Receiver prompts user/policy engine before accepting `TRANSFER_INIT` (checking sender identity, file size quota, and destination policy).
6. **Per-capability authorization**: Grant scoped permissions per paired device (e.g., `transfer:send`, `transfer:receive`), rather than unrestricted agent access.
