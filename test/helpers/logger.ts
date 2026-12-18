import { createLogger, type Logger } from "../../src/infrastructure/logging/logger.js";

export type LogEntry = Record<string, unknown> & { level: string; msg: string };

/** A logger that records every entry in memory instead of writing to stdout. */
export function createTestLogger(): { logger: Logger; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const logger = createLogger("trace", {
    write(line: string) {
      entries.push(JSON.parse(line) as LogEntry);
    },
  });
  return { logger, entries };
}
