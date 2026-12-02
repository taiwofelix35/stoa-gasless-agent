/**
 * Environment handling. Keys are only ever read from the process environment
 * (optionally seeded from a local, git-ignored .env). Nothing here writes a key
 * anywhere, and nothing logs one.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Minimal .env loader (no dependency). Existing variables win over the file. */
export function loadDotEnv(file = ".env"): boolean {
  const path = resolve(process.cwd(), file);
  if (!existsSync(path)) return false;
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return true;
}

export function env(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? undefined : v;
}

export function requireEnv(name: string, why: string): string {
  const v = env(name);
  if (!v) throw new Error(`Missing ${name}: ${why}`);
  return v;
}

const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * Reads a secp256k1 private key from the environment. Accepts 0x-prefixed hex
 * with or without the prefix. Throws a clear error on anything else — it never
 * prints the value back.
 */
export function readPrivateKey(name: string): `0x${string}` | undefined {
  const v = env(name);
  if (!v) return undefined;
  const hex = v.startsWith("0x") || v.startsWith("0X") ? v : `0x${v}`;
  if (!PRIVATE_KEY_RE.test(hex)) {
    throw new Error(
      `${name} is set but is not a 32-byte hex private key (expected 0x + 64 hex characters).`,
    );
  }
  if (/^0x0+$/.test(hex)) throw new Error(`${name} is the zero key; refusing to use it.`);
  return hex.toLowerCase() as `0x${string}`;
}

export function envInt(name: string, fallback: number): number {
  const v = env(name);
  if (v === undefined) return fallback;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer, got "${v}"`);
  return n;
}
