import { parseArgs } from "./config/cli.js";
import { runReceiver } from "./server/run-receiver.js";
import { runSender } from "./client/run-sender.js";
import { runBenchmark } from "./benchmark/run-benchmark.js";
import { runWebAgent } from "./server/run-web.js";

function printHelp(): void {
  console.log(`MeshDrop — LAN-first peer-to-peer file transfer engine

Usage:
  meshdrop web       [--host 0.0.0.0] [--port 7778] [--tcp-port 7777] [--dest ./received]
                     [--name <deviceName>] [--max-upload-mb 2048] [--no-discovery] [--debug]
  meshdrop receive   [--host 0.0.0.0] [--port 7777] [--dest ./received] [--hwm-kb 64] [--debug]
  meshdrop send      --file <path> [--host 127.0.0.1] [--port 7777] [--name <remoteName>]
                     [--id <transferId>] [--mode chunked|stream] [--chunk-size-mb 8]
                     [--concurrency 1] [--hwm-kb 64] [--retries 3] [--debug]
  meshdrop benchmark [--size-mb 64] [--file <path>] [--host <ip>] [--port 7777]
                     [--concurrencies 1,2,4,8,16] [--chunk-size-mb 8] [--hwm-kb 64] [--out <file.json>]
`);
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));

  switch (command) {
    case "web":
      await runWebAgent(flags);
      break;
    case "receive":
      await runReceiver(flags);
      break;
    case "send":
      await runSender(flags);
      break;
    case "benchmark":
      await runBenchmark(flags);
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
