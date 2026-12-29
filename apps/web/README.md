# MeshDrop v2.0 — Vercel WebRTC Room Sharing

Browser-based, multi-device, peer-to-peer file-sharing platform using **Next.js (App Router)** deployed on **Vercel** for the control plane and **WebRTC DataChannels** (with end-to-end **AES-256-GCM** encryption) for direct LAN file transfers.

Vercel **never** receives, stores, proxies, or relays file contents.

## Local development

```bash
cd apps/web
npm install
npm run dev
```

Open `http://localhost:3000`.

## Vercel deployment

1. Import this repository in Vercel.
2. Set **Root Directory** to `apps/web`.
3. Add a durable Upstash Redis / Vercel KV integration (sets `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`).
4. Set `MESHDROP_SESSION_SECRET` to a random 32+ byte hex string.
5. Deploy.

## Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `MESHDROP_SESSION_SECRET` | Production | Signs HTTP-only room session cookies |
| `UPSTASH_REDIS_REST_URL` | Production | Durable room, file metadata, and signaling store |
| `UPSTASH_REDIS_REST_TOKEN` | Production | Auth token for Upstash Redis REST API |

When Upstash environment variables are absent, `store.ts` uses an in-memory fallback for local development only.

## Security notes

- The high-entropy invitation secret lives in the URL `#fragment` and is **never** sent to Vercel; the server stores only its SHA-256 hash.
- Room encryption keys are derived client-side using **HKDF-SHA256** and every chunk is encrypted with **AES-256-GCM** and a unique 96-bit random IV with AAD binding `transferId:chunkIndex`.
- WebRTC uses `iceServers: []` (local host candidates only, no TURN relay) for the same-LAN baseline.
- End-to-end encryption cannot prevent an authorized recipient from saving or redistributing a downloaded file.
