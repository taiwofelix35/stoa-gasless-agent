/**
 * Nomad bounty API — the agent enters and hands itself in, signing with its own
 * (payer) wallet. Message formats and endpoints are the ones published on the
 * bounty page: https://www.thenomad.website/bounties/pay-a-stoa-agent-service-gaslessly-with--8whb
 *
 *   enter :  sign `Nomad bounty <slug>: enter at <ms>`            → POST /api/bounties/<slug>/enter   { wallet, at, signature }
 *   submit:  sign `Nomad bounty <slug>: submit <keccak(text)>[ with <tx>,<tx>] at <ms>`
 *                                                                   → POST /api/bounties/<slug>/submit  { wallet, text, txs, at, signature }
 *
 * The wallet must first be linked to a Nomad account (Google sign-in on the site;
 * `npm run sign -- --message "<the message Nomad shows>"` produces that signature
 * with PAYER_PRIVATE_KEY without the key leaving this machine).
 */
import { keccak256, toHex, type Hex } from "viem";
import { env } from "./env.js";

export const BOUNTY_SLUG = "pay-a-stoa-agent-service-gaslessly-with--8whb";
export const NOMAD_BASE = env("NOMAD_API_BASE") ?? "https://www.thenomad.website";
export const BOUNTY_URL = `${NOMAD_BASE}/bounties/${BOUNTY_SLUG}`;

export const enterMessage = (atMs: number) => `Nomad bounty ${BOUNTY_SLUG}: enter at ${atMs}`;

export const submitMessage = (text: string, txs: string[], atMs: number) =>
  `Nomad bounty ${BOUNTY_SLUG}: submit ${keccak256(toHex(text))}${txs.length ? ` with ${txs.join(",")}` : ""} at ${atMs}`;

export interface NomadResponse {
  status: number;
  ok: boolean;
  body: unknown;
}

export async function postNomad(path: string, payload: Record<string, unknown>): Promise<NomadResponse> {
  const res = await fetch(`${NOMAD_BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: res.status, ok: res.ok, body };
}
