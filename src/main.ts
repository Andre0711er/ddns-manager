import { bootstrap } from "./bootstrap.js";
import { ConfigError } from "./config.js";
import { registerShutdown } from "./server.js";

try {
  const { server, logger } = await bootstrap({ env: process.env });
  registerShutdown(process, server, logger, (code) => process.exit(code));
} catch (error) {
  // The logger may not exist yet (invalid config), so report on stderr directly.
  process.stderr.write(`${error instanceof ConfigError ? error.message : String(error)}\n`);
  process.exit(1);
}
