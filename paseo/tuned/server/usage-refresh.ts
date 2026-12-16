import { execCommand } from "@getpaseo/plugin/server";
import { homedir } from "node:os";

const REFRESH_INTERVAL_MS = 5 * 60_000;
const REFRESH_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

/**
 * Paseo's built-in Antigravity usage source is manual-only: its cached report does not
 * refresh until a client forces usage. The matrix reads Paseo's cached provider list, so
 * keep manual sources fresh on every host running this plugin.
 */
export function startUsageRefresh(): () => void {
  const home = process.env["HOME"] ?? homedir();
  const paseo = process.env["PASEO_CLI"] ?? "paseo";
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    PASEO_HOME: process.env["PASEO_HOME"] ?? `${home}/.paseo`,
  };
  const controller = new AbortController();
  let stopped = false;
  let inFlight = false;

  const refresh = (): void => {
    if (stopped || inFlight) return;
    inFlight = true;
    void execCommand(paseo, ["usage", "ls", "--json", "--refresh"], {
      env,
      cwd: home,
      timeout: REFRESH_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER_BYTES,
      signal: controller.signal,
    })
      .catch((cause) => {
        if (stopped) return;
        const message = cause instanceof Error ? cause.message : String(cause);
        console.warn(`paseo-tuned: usage refresh failed: ${message}`);
      })
      .finally(() => {
        inFlight = false;
      });
  };

  refresh();
  const timer = setInterval(refresh, REFRESH_INTERVAL_MS);
  timer.unref?.();

  return () => {
    stopped = true;
    clearInterval(timer);
    controller.abort();
  };
}
