/**
 * Small console helpers (ANSI colours, no dependencies). Output is plain when
 * stdout is not a TTY or NO_COLOR is set.
 */
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string, s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);

export const ui = {
  bold: (s: string) => c("1", s),
  dim: (s: string) => c("2", s),
  green: (s: string) => c("32", s),
  red: (s: string) => c("31", s),
  yellow: (s: string) => c("33", s),
  cyan: (s: string) => c("36", s),
};

export function step(n: number, title: string): void {
  console.log(`\n${ui.bold(ui.cyan(`[${n}]`))} ${ui.bold(title)}`);
}

export function kv(key: string, value: unknown): void {
  const v = typeof value === "string" ? value : JSON.stringify(value, (_, x) => (typeof x === "bigint" ? x.toString() : x));
  console.log(`    ${ui.dim(key.padEnd(18))} ${short(v)}`);
}

/** Shorten long hex values in the middle so lines stay readable */
export function short(s: string): string {
  return s.replace(/0x[0-9a-fA-F]{64,}/g, (m) => `${m.slice(0, 12)}…${m.slice(-6)} (${m.length - 2} hex)`);
}

export function printChecks(checks: { id: string; label: string; ok: boolean; required: boolean; detail: string }[]): void {
  for (const ch of checks) {
    const mark = ch.ok ? ui.green("✔") : ch.required ? ui.red("✘") : ui.yellow("!");
    const req = ch.required ? "" : ui.dim(" (advisory)");
    console.log(`  ${mark} ${ch.label}${req}`);
    console.log(`      ${ui.dim(ch.detail)}`);
  }
}

export const failedRequired = (checks: { ok: boolean; required: boolean }[]) => checks.filter((c) => c.required && !c.ok);

export function die(msg: string, code = 1): never {
  console.error(`\n${ui.red("Error:")} ${msg}`);
  process.exit(code);
}
