#!/usr/bin/env node
/**
 * Creates the two wallets this agent needs and writes them to .env (git-ignored):
 *
 *   PAYER_PRIVATE_KEY    signs the EIP-3009 authorization — holds USDG, never needs ETH
 *   RELAYER_PRIVATE_KEY  submits the authorization and pays the gas — holds a little ETH
 *
 * Keys are generated locally (viem, OS randomness) and written to .env only. This script
 * prints the two public addresses and never a key. Existing .env is not overwritten
 * unless --force is given.
 *
 *   npm run wallet            # create both wallets
 *   npm run wallet -- --force # replace the keys in .env (old wallets are NOT deleted on-chain)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const force = process.argv.includes("--force");
const envPath = resolve(process.cwd(), ".env");
const examplePath = resolve(process.cwd(), ".env.example");

if (existsSync(envPath) && !force) {
  console.error(".env already exists. Nothing done. Use --force to replace the keys in it.");
  process.exit(1);
}

const payer = generatePrivateKey();
const relayer = generatePrivateKey();
const payerAddress = privateKeyToAccount(payer).address;
const relayerAddress = privateKeyToAccount(relayer).address;

const template = existsSync(examplePath) ? readFileSync(examplePath, "utf8") : "PAYER_PRIVATE_KEY=\nRELAYER_PRIVATE_KEY=\n";
const env = template
  .replace(/^PAYER_PRIVATE_KEY=.*$/m, `PAYER_PRIVATE_KEY=${payer}`)
  .replace(/^RELAYER_PRIVATE_KEY=.*$/m, `RELAYER_PRIVATE_KEY=${relayer}`)
  .replace(/^# Copy to \.env.*$/m, "# Created by `npm run wallet`. Private. Never commit.")
  .replace(/^# NEVER commit.*$/m, "# NEVER commit this file.");

writeFileSync(envPath, env.endsWith("\n") ? env : env + "\n", { mode: 0o600 });

console.log("Wrote .env (git-ignored, mode 0600). Keep a backup of the keys if you want to keep these wallets.\n");
console.log(`RELAYER (send ETH here — pays gas; also swaps a little ETH into USDG for the payer)`);
console.log(`  ${relayerAddress}`);
console.log(`PAYER  (receives USDG from the relayer; needs NO ETH — this is the gasless wallet)`);
console.log(`  ${payerAddress}`);
console.log("\nRobinhood Chain mainnet · chain id 4663 · explorer https://robinhoodchain.blockscout.com");
