import { type Config, type Environment, loadConfig, type ReadFile } from "./config.js";

const WILDCARD_HOSTS = new Set(["0.0.0.0", "::"]);
export const HEALTHCHECK_TIMEOUT_MS = 4000;

/** URL of the health endpoint as seen from inside the container. */
export function healthUrl(config: Pick<Config, "host" | "port">): string {
  const host =
    config.host === undefined || WILDCARD_HOSTS.has(config.host) ? "127.0.0.1" : config.host;
  const hostPart = host.includes(":") ? `[${host}]` : host;
  return `http://${hostPart}:${config.port}/healthz`;
}

/**
 * Container health check: resolves the configuration exactly like the app
 * (including `_FILE` variables) and probes `/healthz`. Returns the exit code.
 */
export async function runHealthcheck(
  env: Environment,
  fetchFn: typeof fetch = fetch,
  readFile?: ReadFile,
): Promise<0 | 1> {
  try {
    const response = await fetchFn(healthUrl(loadConfig(env, readFile)), {
      signal: AbortSignal.timeout(HEALTHCHECK_TIMEOUT_MS),
    });
    return response.ok ? 0 : 1;
  } catch {
    return 1;
  }
}
