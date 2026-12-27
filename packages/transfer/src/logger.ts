export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export function createLogger(component: string, minLevel: LogLevel = "info", silent = false): Logger {
  const threshold = LEVEL_WEIGHT[minLevel];

  const emit = (level: LogLevel, event: string, fields?: Record<string, unknown>) => {
    if (silent || LEVEL_WEIGHT[level] < threshold) return;
    const record = {
      ts: new Date().toISOString(),
      level,
      component,
      event,
      ...fields,
    };
    const line = JSON.stringify(record) + "\n";
    if (level === "error" || level === "warn") {
      process.stderr.write(line);
    } else {
      process.stdout.write(line);
    }
  };

  return {
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
  };
}
