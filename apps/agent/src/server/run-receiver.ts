import path from "node:path";
import { createLogger, MeshDropReceiver } from "../../../../packages/transfer/src/index.js";
import { getNumberFlag, getStringFlag } from "../config/cli.js";

export async function runReceiver(flags: Record<string, string | boolean>): Promise<void> {
  const host = getStringFlag(flags, "host", "0.0.0.0")!;
  const port = getNumberFlag(flags, "port", 7777);
  const dest = path.resolve(getStringFlag(flags, "dest", "./received")!);
  const hwmKb = getNumberFlag(flags, "hwm-kb", 64);

  const logger = createLogger("receiver", flags["debug"] ? "debug" : "info");
  const receiver = new MeshDropReceiver({
    host,
    port,
    destinationDir: dest,
    highWaterMark: hwmKb * 1024,
    logger,
  });

  await receiver.start();

  const shutdown = async () => {
    await receiver.stop();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}
