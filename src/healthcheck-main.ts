import { runHealthcheck } from "./healthcheck.js";

process.exit(await runHealthcheck(process.env));
