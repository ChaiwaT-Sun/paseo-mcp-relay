import { chmod, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

/**
 * Per-machine configuration. It lives outside the plugin folder (and outside git):
 *   ~/.paseo-mcp-relay/config.json   (override with PASEO_MCP_RELAY_CONFIG)
 */
export const DEFAULT_CONFIG_PATH = join(homedir(), ".paseo-mcp-relay", "config.json");
/** Used when the config has no relay_url. Any relay that speaks the same protocol can be set instead. */
export const DEFAULT_RELAY_URL = "https://paseo.tomatolab.tech";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const machineIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "machine_id must be 1-64 letters, digits, '.', '_' or '-'");

const configSchema = z
  .object({
  relay_url: z
    .string()
    .url()
    .refine((value) => {
      const url = new URL(value);
      // Plain http is only allowed for a local mock relay.
      return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
    }, "relay_url must be https:// (http:// is allowed only for localhost)")
    .default(DEFAULT_RELAY_URL),
  /** This machine's name, sent with every result. Must match the name the relay has for this token. */
  machine_id: machineIdSchema.optional(),
  token: z.string().min(16, "token looks too short").optional(),
  /** One-time code from the relay's account page. Exchanged for token + machine_id on first start. */
  pairing_code: z
    .string()
    .transform((v) => v.replace(/[\s-]/g, "").toUpperCase())
    .optional(),
  /** Local Paseo daemon address. Defaults to the daemon's default listen address. */
  daemon_url: z.string().min(1).default("127.0.0.1:6767"),
  /** Only needed when the local daemon has a password set. */
  daemon_password: z.string().optional(),
  })
  .refine((c) => (c.token && c.machine_id) || c.pairing_code, {
    message: "set either token and machine_id, or a pairing_code from the relay",
  });

export type RelayConfig = z.infer<typeof configSchema>;

export type ConfigResult =
  | { ok: true; config: RelayConfig; path: string; warnings: string[] }
  | { ok: false; path: string; error: string };

export function configPath(): string {
  return process.env.PASEO_MCP_RELAY_CONFIG?.trim() || DEFAULT_CONFIG_PATH;
}

export async function loadConfig(path = configPath()): Promise<ConfigResult> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, path, error: code === "ENOENT" ? "config file not found" : `cannot read config (${code ?? "error"})` };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, path, error: "config is not valid JSON" };
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    // Report field names and messages only; never echo values (the token is in there).
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
    return { ok: false, path, error: `invalid config: ${issues.join("; ")}` };
  }
  const warnings: string[] = [];
  try {
    const mode = (await stat(path)).mode & 0o777;
    if (mode & 0o077) warnings.push(`config file is readable by other users (mode ${mode.toString(8)}); run chmod 600`);
  } catch {
    // Ignore: the file was just read.
  }
  return { ok: true, config: parsed.data, path, warnings };
}

/**
 * Stores the credentials from /plugin/enroll: sets token and machine_id, removes pairing_code,
 * keeps every other key. Written to a temp file, chmod 600, then renamed over the config.
 */
export async function saveEnrollment(path: string, enrolled: { token: string; machine_id: string }): Promise<void> {
  const current = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  const { pairing_code: _used, ...rest } = current;
  const next = { ...rest, machine_id: enrolled.machine_id, token: enrolled.token };
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

/** Host part of the relay URL, safe to show in UI and logs. */
export function relayHost(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return "invalid-url";
  }
}
