import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../../../../packages/transfer/src/index.js";
import { getNumberFlag, getStringFlag } from "../config/cli.js";
import { LanDiscovery } from "../discovery/mdns.js";
import { AgentState } from "./agent-state.js";
import { HttpAgentServer } from "./http-server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// dist/apps/agent/src/server -> repo root/apps/dashboard/dist
const DEFAULT_DASHBOARD_DIST = path.resolve(__dirname, "../../../../../apps/dashboard/dist");

export async function runWebAgent(flags: Record<string, string | boolean>): Promise<void> {
  const host = getStringFlag(flags, "host", "0.0.0.0")!;
  const httpPort = getNumberFlag(flags, "port", 7778);
  const tcpPort = getNumberFlag(flags, "tcp-port", 7777);
  const dest = path.resolve(getStringFlag(flags, "dest", "./received")!);
  const name = getStringFlag(flags, "name");
  const maxUploadMb = getNumberFlag(flags, "max-upload-mb", 2048);
  const hwmKb = getNumberFlag(flags, "hwm-kb", 64);
  const disableDiscovery = flags["no-discovery"] === true;

  const logger = createLogger("web-agent", flags["debug"] ? "debug" : "info");
  const state = new AgentState({
    ...(name !== undefined ? { name } : {}),
    host,
    httpPort,
    tcpPort,
    destinationDir: dest,
    maxUploadBytes: Math.floor(maxUploadMb * 1024 * 1024),
    highWaterMark: Math.floor(hwmKb * 1024),
    logger,
  });

  await state.start();
  const httpServer = new HttpAgentServer({
    state,
    dashboardDistDir: DEFAULT_DASHBOARD_DIST,
  });
  await httpServer.start();

  const discovery = disableDiscovery ? null : new LanDiscovery(state);
  discovery?.start();

  const info = state.getLocalDeviceInfo();
  console.log(`\nMeshDrop Web Agent running`);
  console.log(`  Device     : ${info.name} (${info.platform})`);
  console.log(`  Dashboard  : http://${info.lanIps[0] ?? "127.0.0.1"}:${info.httpPort}`);
  console.log(`  Local URL  : http://127.0.0.1:${info.httpPort}`);
  console.log(`  TCP Engine : ${host}:${info.tcpPort}`);
  console.log(`  Received   : ${dest}`);
  console.log(`  Notice     : Unencrypted LAN prototype. Use on trusted Wi-Fi only.\n`);

  const shutdown = async () => {
    discovery?.stop();
    await httpServer.stop();
    await state.stop();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}
