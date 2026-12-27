import dgram from "node:dgram";
import type { AgentState } from "../server/agent-state.js";

const MULTICAST_ADDR = "239.255.77.77";
const MULTICAST_PORT = 41234;
const BEACON_INTERVAL_MS = 5000;

interface DiscoveryBeacon {
  service: "meshdrop";
  id: string;
  name: string;
  platform: string;
  httpPort: number;
  tcpPort: number;
  protocolVersion: number;
}

/**
 * Optional zero-dependency LAN multicast discovery.
 * Never blocks manual IP connectivity if a router or firewall drops multicast traffic.
 */
export class LanDiscovery {
  private readonly state: AgentState;
  private socket: dgram.Socket | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(state: AgentState) {
    this.state = state;
  }

  public start(): void {
    try {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      this.socket = sock;

      sock.on("error", (err) => {
        this.state.logger.warn("discovery_disabled", { reason: err.message });
        this.stop();
      });

      sock.on("message", (msg, rinfo) => {
        try {
          const parsed = JSON.parse(msg.toString("utf8")) as Partial<DiscoveryBeacon>;
          if (
            parsed.service !== "meshdrop" ||
            typeof parsed.id !== "string" ||
            parsed.id === this.state.id ||
            typeof parsed.name !== "string" ||
            typeof parsed.httpPort !== "number" ||
            typeof parsed.tcpPort !== "number" ||
            typeof parsed.protocolVersion !== "number"
          ) {
            return;
          }
          this.state.registerDiscoveredPeer({
            id: parsed.id,
            name: parsed.name,
            platform: typeof parsed.platform === "string" ? parsed.platform : "unknown",
            host: rinfo.address,
            httpPort: parsed.httpPort,
            tcpPort: parsed.tcpPort,
            protocolVersion: parsed.protocolVersion,
          });
        } catch {
          // Ignore malformed datagrams
        }
      });

      sock.bind(MULTICAST_PORT, () => {
        try {
          sock.addMembership(MULTICAST_ADDR);
          sock.setMulticastTTL(1);
        } catch {
          // Proceed silently if multicast membership is unavailable
        }
        this.broadcastBeacon();
        this.timer = setInterval(() => this.broadcastBeacon(), BEACON_INTERVAL_MS);
        this.timer.unref();
      });
    } catch (err) {
      this.state.logger.warn("discovery_unavailable", {
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private broadcastBeacon(): void {
    if (!this.socket) return;
    const local = this.state.getLocalDeviceInfo();
    const beacon: DiscoveryBeacon = {
      service: "meshdrop",
      id: local.id,
      name: local.name,
      platform: local.platform,
      httpPort: local.httpPort,
      tcpPort: local.tcpPort,
      protocolVersion: local.protocolVersion,
    };
    const buf = Buffer.from(JSON.stringify(beacon), "utf8");
    this.socket.send(buf, 0, buf.byteLength, MULTICAST_PORT, MULTICAST_ADDR, () => {});
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // Ignore already-closed socket
      }
      this.socket = null;
    }
  }
}
