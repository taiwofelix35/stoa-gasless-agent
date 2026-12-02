#!/usr/bin/env node
/**
 * Self-check before hand-in: the repository must contain no secrets.
 *
 *   node scripts/secret-scan.mjs
 *
 * Fails (exit 1) when:
 *   - .env or any key-like file is tracked by git,
 *   - a tracked file contains a private-key-shaped literal (0x + 64 hex) outside the
 *     allow-listed paths (evidence/, docs/, README.md) — hits there are public
 *     on-chain values (tx hash / nonce) and are listed as notes for a human to confirm,
 *   - a tracked file contains `PRIVATE_KEY=` (or SEED/MNEMONIC) followed by a value.
 *
 * Uses `git ls-files` inside a git repo, otherwise walks the tree (skipping
 * node_modules, runs, .git, scratch).
 */
import { execSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const ALLOW_64HEX = [/^evidence\//, /^docs\//, /^README\.md$/];
const SKIP_DIRS = new Set(["node_modules", "runs", ".git", "scratch"]);
const BINARY = /\.(png|jpe?g|gif|webp|ico|pdf|zip)$/i;

function gitFiles() {
  try {
    return execSync("git ls-files", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean);
  } catch {
    return null;
  }
}
function walk(dir = "") {
  const out = [];
  for (const name of readdirSync(dir ? join(ROOT, dir) : ROOT)) {
    if (SKIP_DIRS.has(name)) continue;
    const rel = dir ? `${dir}/${name}` : name;
    const st = statSync(join(ROOT, rel));
    if (st.isDirectory()) out.push(...walk(rel));
    else out.push(rel);
  }
  return out;
}

const tracked = gitFiles();
const files = tracked ?? walk();
const problems = [];
const notes = [];
const KEY_FILE = /(^|\/)(\.env(\..*)?|.*\.(pem|key|mnemonic)|keystore.*|signature\.json)$/i;
const KEY_LIT = /0x[0-9a-fA-F]{64,}/g;
// `PRIVATE_KEY=0x<≥20 hex>` (optionally quoted) — a real key, not the "0x…" / "<…>" placeholders used in docs
const ENV_KEY = /(PRIVATE_KEY|SEED|MNEMONIC)\s*=\s*["']?(0x)?[0-9a-fA-F]{20,}/;

for (const f of files) {
  if (KEY_FILE.test(f) && !/\.env\.example$/.test(f)) problems.push(`tracked secret-like file: ${f}`);
  if (BINARY.test(f)) continue;
  let text;
  try {
    text = readFileSync(join(ROOT, f), "utf8");
  } catch {
    continue;
  }
  const envKey = ENV_KEY.exec(text);
  if (envKey) problems.push(`${f}: looks like a filled-in secret (${envKey[0].slice(0, 24)}…)`);
  const hits = text.match(KEY_LIT);
  if (hits) {
    const list = hits.slice(0, 3).map((h) => `${h.slice(0, 14)}…`).join(", ") + (hits.length > 3 ? ", …" : "");
    const line = `${f}: ${hits.length} × 64-hex literal (${list})`;
    (ALLOW_64HEX.some((re) => re.test(f)) ? notes : problems).push(line);
  }
}

console.log(`scanned ${files.length} files (${tracked ? "git ls-files" : "file walk"})`);
for (const n of notes) console.log(`  note     ${n}  — confirm these are public hashes (tx / nonce), not keys`);
for (const p of problems) console.log(`  PROBLEM  ${p}`);
if (problems.length) {
  console.error("\nsecret-scan: FAILED");
  process.exit(1);
}
console.log("secret-scan: OK — no secrets found");
