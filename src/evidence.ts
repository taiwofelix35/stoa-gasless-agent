/**
 * Run artifacts. Two directories:
 *   runs/     — full detail of every run (typed data, terms, checks, result). Git-ignored.
 *   evidence/ — the hand-in-safe summary of a *live* run (tx hash, explorer link,
 *               proof header, service result). Contains no secrets by construction.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { RUNS_DIR } from "./config.js";

export function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
}

export function ensureDir(dir: string): string {
  const abs = resolve(process.cwd(), dir);
  if (!existsSync(abs)) mkdirSync(abs, { recursive: true });
  return abs;
}

/** Writes JSON (bigints as strings) and returns the path. */
export function writeJson(dir: string, name: string, data: unknown): string {
  const abs = join(ensureDir(dir), name);
  writeFileSync(abs, JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
  return abs;
}

export const newRunDir = (label: string) => `${RUNS_DIR}/${stamp()}-${label}`;
