# MeshDrop Benchmarks & Network Baseline (Phase 0)

Before measuring MeshDrop file-transfer performance, establish the raw network ceiling between the two hosts using `iperf3`. Do not assume advertised link speed equals achievable throughput.

## 1. Install `iperf3`

- **Ubuntu / Debian / WSL**: `sudo apt install iperf3`
- **Windows**: download official binaries or `winget install iperf3`
- **macOS**: `brew install iperf3`

## 2. Baseline commands

Start the server on the **receiver** machine (default port `5201`):

```bash
iperf3 -s
```

From the **sender** machine, replace `<RECEIVER_IP>` with the receiver's LAN IP address.

### Single TCP stream (normal forward throughput)

```bash
iperf3 -c <RECEIVER_IP> -t 15
```

### Multiple parallel TCP streams (2, 4, 8, 16)

```bash
iperf3 -c <RECEIVER_IP> -P 2 -t 15
iperf3 -c <RECEIVER_IP> -P 4 -t 15
iperf3 -c <RECEIVER_IP> -P 8 -t 15
iperf3 -c <RECEIVER_IP> -P 16 -t 15
```

### Reverse-direction throughput (receiver -> sender)

```bash
iperf3 -c <RECEIVER_IP> -R -t 15
```

For machine-readable JSON output, append `-J`:

```bash
iperf3 -c <RECEIVER_IP> -P 4 -t 15 -J > iperf3-p4.json
```

## 3. Theoretical vs. achievable vs. file-transfer throughput

These three numbers are always different:

1. **Theoretical link speed (PHY rate)**  
   The nominal signaling rate of the physical medium (e.g., 1 Gbps Ethernet, 1200 Mbps Wi-Fi 6 PHY). It does not account for framing, MAC contention, retransmissions, half-duplex Wi-Fi airtime, or TCP/IP headers.

2. **Achievable network throughput (`iperf3` goodput)**  
   The sustained TCP payload rate measured purely in memory between two hosts. It includes Ethernet/IP/TCP overhead, congestion control, socket buffer sizing, NIC offloads, and real wireless interference, but excludes disk I/O and application hashing.
   - Example: a 1 Gbps Ethernet link typically tops out near ~940 Mbps (~117 MB/s) in `iperf3`.
   - Wi-Fi links vary dramatically with signal strength, channel width, and interference.

3. **Actual file-transfer throughput (MeshDrop end-to-end)**  
   The rate measured from reading bytes off the sender's storage, framing and sending them over TCP, hashing (SHA-256) on both ends, writing non-overlapping ranges to the receiver's storage, persisting chunk state, and verifying the final file hash.
   - Always bounded by `min(sender disk read, network goodput, receiver disk write, CPU hashing/framing)`.

Comparing MeshDrop against `iperf3` tells you *where* the bottleneck is:
- If MeshDrop is close to `iperf3`, the network is the bottleneck.
- If `iperf3` is much higher than MeshDrop, look at disk I/O, SHA-256 CPU cost, chunk size, syscall overhead, or protocol framing.

## 4. Running MeshDrop concurrency benchmarks (Phase 3)

After building (`npm run build`), run the repeatable benchmark against a real receiver or in self-contained loopback mode:

```bash
# Self-contained loopback benchmark (1, 2, 4, 8, 16 connections)
npm run benchmark -- --size-mb 64 --concurrencies 1,2,4,8,16 --out benchmark-results/latest.json

# Against a remote receiver already listening on <RECEIVER_IP>:7777
npm run benchmark -- --host <RECEIVER_IP> --port 7777 --file ./testdata.bin --concurrencies 1,2,4,8,16 --out benchmark-results/lan.json
```

Each run records:
- Concurrency level
- Total transfer duration (ms)
- Throughput (MB/s, decimal `10^6` bytes/s and reported clearly)
- Process CPU time (user + system ms)
- Peak RSS / heap memory usage (bytes)
- Failed chunks and retry count
- Final SHA-256 integrity status

> **Note**: Do not record placeholder numbers here. Populate your own table from actual `iperf3` and `npm run benchmark` runs on your target LAN hardware.
