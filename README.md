# MeshDrop

LAN-first, peer-to-peer file transfer engine built with Node.js and TypeScript (zero runtime dependencies).

> **Security notice**: This initial prototype runs over plain TCP without TLS or device authentication. It enforces strict message validation and path-traversal protection, so it is safe to test on trusted local networks only — **do not treat it as production-secure** until TLS 1.3 and Ed25519 device pairing are implemented (see [architecture.md](docs/architecture.md)).

## Requirements

- Node.js >= 22
- npm >= 10

## Quick start

```bash
npm install
npm run build:all
npm test
```

### Run Web Dashboard + Agent (v1.1)

```bash
# Device A
npm run web -- --host 0.0.0.0 --port 7778 --tcp-port 7777 --dest ./received --name "Fedora"

# Device B
npm run web -- --host 0.0.0.0 --port 7778 --tcp-port 7777 --dest ./received --name "Android"
```

Open `http://<DEVICE_IP>:7778` in each device's browser. Connect via manual LAN IP (or automatic multicast discovery when supported by the router), upload a file to your local agent, accept it on the receiving device, and monitor live progress over WebSocket while the file transfers directly agent-to-agent over TCP.

### Run CLI receiver (terminal 1)

```bash
npm run receive -- --host 0.0.0.0 --port 7777 --dest ./received
```

### Send a file (terminal 2)

```bash
# Phase 2 chunked, concurrent, resumable transfer (default)
npm run send -- --host 127.0.0.1 --port 7777 --file ./sample.bin --concurrency 4 --chunk-size-mb 8

# Phase 1 single-connection streaming transfer
npm run send -- --host 127.0.0.1 --port 7777 --file ./sample.bin --mode stream

# Resume an interrupted transfer by passing the same --id
npm run send -- --host 127.0.0.1 --port 7777 --file ./sample.bin --id <transferId>
```

### Run concurrency benchmark (Phase 3)

```bash
# Self-contained loopback benchmark (1, 2, 4, 8, 16 connections)
npm run benchmark -- --size-mb 64 --concurrencies 1,2,4,8,16 --out benchmark-results/latest.json
```

## Project structure

```text
meshdrop/
  apps/agent/src/
    benchmark/    # Concurrency benchmark runner (JSON + terminal summary)
    client/       # Sender CLI entrypoint
    config/       # Minimal flag parser
    server/       # Receiver CLI entrypoint
    index.ts      # CLI dispatcher
  packages/protocol/src/
    messages.ts   # Versioned control message types and defaults
    validation.ts # Strict runtime validation + path traversal guards
    framing.ts    # Length-prefixed JSON framing + exact-byte reader
    index.ts
  packages/transfer/src/
    integrity/    # Streaming SHA-256 helpers
    persistence/  # Atomic manifest persistence + on-disk reconciliation
    receiver/     # TCP receiver (stream + chunked, resume, verification)
    scheduler/    # Bounded shared pending-chunk queue with retries
    sender/       # Streaming sender + bounded worker pool
    logger.ts     # Structured JSON logger
    index.ts
  tests/
    integration/  # Stream, chunked, empty, large, invalid meta/path tests
    reliability/  # Resume after restart, corrupt chunk, retry, duplicate tests
    performance/  # Bounded memory verification test
  docs/
    architecture.md
    protocol.md
    transfer-engine.md
    benchmarks.md
```

## Documentation

- [docs/architecture.md](docs/architecture.md) — Modular monolith layout & next security phase (TLS 1.3 + Ed25519)
- [docs/protocol.md](docs/protocol.md) — Wire format, message types, validation rules
- [docs/transfer-engine.md](docs/transfer-engine.md) — Streaming, backpressure, chunking, recovery, and memory notes
- [docs/benchmarks.md](docs/benchmarks.md) — Phase 0 `iperf3` baseline guide & Phase 3 benchmarking
# MeshDrop
