import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Where the audit head-anchor key lives: EXPILOT_AUDIT_KEY_FILE, else `.expilot/audit.key` NEXT TO (not inside) the
 * experiments directory, so whoever edits experiments/<key>/ does not also hold the key.
 */
export function auditKeyPath(experimentsDir: string, env: Record<string, string | undefined> = process.env): string {
  const fromEnv = env["EXPILOT_AUDIT_KEY_FILE"];
  return fromEnv && fromEnv.trim() !== "" ? resolve(fromEnv) : join(dirname(resolve(experimentsDir)), ".expilot", "audit.key");
}

/** Read the key, creating it (random 256 bits, mode 0600) on first use. Race-safe: an existing file always wins. */
export function loadAuditKey(experimentsDir: string, env: Record<string, string | undefined> = process.env): string {
  const path = auditKeyPath(experimentsDir, env);
  try {
    const existing = readFileSync(path, "utf8").trim();
    if (existing.length >= 32) return existing;
  } catch {
    // not created yet
  }
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  return readFileSync(path, "utf8").trim();
}
