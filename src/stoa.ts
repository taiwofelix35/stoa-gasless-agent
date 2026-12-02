/**
 * Stoa agent-services API client: list services, read the 402 payment terms,
 * verify a payment (read-only unless consume=1), and call a paid service with
 * the proof header.
 */
import {
  CHAIN_ID,
  NETWORK,
  REQUEST_TIMEOUT_MS,
  STOA_API_BASE,
  USDG,
} from "./config.js";
import type {
  CallAnswer,
  Service,
  ServiceCallResult,
  ServicesResponse,
  VerifyAnswer,
} from "./types.js";
import { getAddress, type Address, type Hex } from "viem";

export const PROOF_SCHEME = "stoa3009";

async function get(url: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    headers: { accept: "application/json", ...headers },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

/** GET /api/v1/services */
export async function listServices(): Promise<Service[]> {
  const res = await get(`${STOA_API_BASE}/services`);
  if (!res.ok) throw new Error(`GET /services answered HTTP ${res.status}`);
  const body = (await res.json()) as ServicesResponse;
  return body.services ?? [];
}

export async function getService(id: string): Promise<Service | undefined> {
  return (await listServices()).find((s) => s.id === id);
}

/** GET /api/v1/services/<id>/call — a fresh payment request (nonce, payment id and block are per request) */
export async function fetchPaymentRequest(serviceId: string): Promise<CallAnswer> {
  const res = await get(`${STOA_API_BASE}/services/${encodeURIComponent(serviceId)}/call`);
  const text = await res.text();
  let body: Partial<CallAnswer> & { error?: string };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new Error(`GET /services/${serviceId}/call returned non-JSON (HTTP ${res.status})`);
  }
  if (!res.ok) {
    throw new Error(`GET /services/${serviceId}/call answered HTTP ${res.status}: ${body.error ?? text.slice(0, 200)}`);
  }
  if (!body.pay || !body.x402 || !body.then) {
    throw new Error(`Unexpected /call answer shape for ${serviceId}: ${text.slice(0, 300)}`);
  }
  return body as CallAnswer;
}

/**
 * Sanity-check the payment terms against what we know: USDG on Robinhood Chain,
 * the seller's wallet, and the expected proof-header template. Returns a list of
 * problems (empty = fine). Any problem is a reason to stop before signing.
 */
export function validateTerms(answer: CallAnswer, service?: Service): string[] {
  const problems: string[] = [];
  const x = answer.x402;
  if (x.network !== NETWORK) problems.push(`network is ${x.network}, expected ${NETWORK}`);
  if (x.scheme !== "exact") problems.push(`scheme is ${x.scheme}, expected "exact"`);
  if (x.x402Version !== 1) problems.push(`x402Version is ${x.x402Version}, expected 1`);
  if (x.asset.toLowerCase() !== USDG.address.toLowerCase()) {
    problems.push(`asset is ${x.asset}, expected USDG ${USDG.address}`);
  }
  if (x.extra?.name !== USDG.eip712Name || x.extra?.version !== USDG.eip712Version) {
    problems.push(`EIP-712 name/version is ${x.extra?.name}/${x.extra?.version}, expected ${USDG.eip712Name}/${USDG.eip712Version}`);
  }
  const d = x.sign?.domain ?? {};
  if (d.name !== USDG.eip712Name || d.version !== USDG.eip712Version) {
    problems.push(`sign.domain name/version is ${d.name}/${d.version}, expected ${USDG.eip712Name}/${USDG.eip712Version}`);
  }
  if (Number(d.chainId) !== CHAIN_ID) problems.push(`sign.domain.chainId is ${d.chainId}, expected ${CHAIN_ID}`);
  if ((d.verifyingContract ?? "").toLowerCase() !== USDG.address.toLowerCase()) {
    problems.push(`sign.domain.verifyingContract is ${d.verifyingContract}, expected USDG ${USDG.address}`);
  }
  if (x.sign?.primaryType !== "TransferWithAuthorization") {
    problems.push(`primaryType is ${x.sign?.primaryType}, expected TransferWithAuthorization`);
  }
  const seller = service?.wallet ?? answer.service?.wallet;
  if (seller && x.payTo.toLowerCase() !== seller.toLowerCase()) {
    problems.push(`payTo ${x.payTo} is not the listing's wallet ${seller}`);
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(x.payTo ?? "")) problems.push(`payTo "${x.payTo}" is not an address`);
  if (!/^0x[0-9a-fA-F]{64}$/.test(x.nonce ?? "")) problems.push(`nonce "${x.nonce}" is not bytes32`);
  if (!/^\d+$/.test(x.maxAmountRequired ?? "") || BigInt(x.maxAmountRequired ?? "0") <= 0n) {
    problems.push(`maxAmountRequired "${x.maxAmountRequired}" is not a positive integer`);
  }
  if (!Number.isFinite(x.maxTimeoutSeconds) || x.maxTimeoutSeconds <= 0) {
    problems.push(`maxTimeoutSeconds "${x.maxTimeoutSeconds}" is not a positive number`);
  }
  const template = x.header?.["X-Stoa-Pay"] ?? "";
  const expectedPrefix = `${PROOF_SCHEME}:${answer.service.id}:${answer.pay.id}:${answer.pay.block}:`;
  if (!template.startsWith(expectedPrefix)) {
    problems.push(`proof header template "${template}" does not start with ${expectedPrefix}<payer>`);
  }
  if (!/^https:\/\//.test(answer.service.endpoint ?? "")) {
    problems.push(`service endpoint "${answer.service.endpoint}" is not https`);
  }
  return problems;
}

/** The proof header for a gasless payment: stoa3009:<service>:<payment id>:<block>:<payer> */
export function buildProofHeader(answer: CallAnswer, payer: Address): string {
  const template = answer.x402.header["X-Stoa-Pay"];
  const header = template.replace("<payer address>", getAddress(payer));
  if (header === template) throw new Error(`Proof header template has no "<payer address>" placeholder: ${template}`);
  return header;
}

/** GET /api/v1/services/verify — read-only unless consume is true */
export async function verifyPayment(
  serviceId: string,
  pay: string,
  consume = false,
): Promise<VerifyAnswer> {
  const u = new URL(`${STOA_API_BASE}/services/verify`);
  u.searchParams.set("service", serviceId);
  u.searchParams.set("pay", pay);
  if (consume) u.searchParams.set("consume", "1");
  const res = await get(u.toString());
  const body = (await res.json().catch(() => ({}))) as VerifyAnswer & { error?: string };
  if (!res.ok && body.error) throw new Error(`verify answered HTTP ${res.status}: ${body.error}`);
  return body;
}

/** Call the paid service endpoint with the proof header */
export async function callService(
  endpoint: string,
  proofHeader: string,
  params: Record<string, string> = {},
): Promise<ServiceCallResult> {
  const u = new URL(endpoint);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const res = await get(u.toString(), { "X-Stoa-Pay": proofHeader });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { url: u.toString(), status: res.status, ok: res.ok, body, text };
}

/** GET /api/v1/quote — Stoa's swap route, returned as a ready-to-send transaction */
export interface Quote {
  chain: string;
  chainId: number;
  router: Address;
  sellToken: Address;
  buyToken: Address;
  amountIn: string;
  amountOut: string;
  minOut: string;
  slippageBps: number;
  priceImpactPct: number;
  route: { legs: { venue: Address; isPool: boolean; name: string }[] };
  fee: { protocolBps: number; note?: string };
  quotedAt: number;
  validForSeconds: number;
  deadline: number;
  tx: { to: Address; chainId: number; value: string; data: Hex };
}

export interface QuoteRequest {
  sellToken: string;
  buyToken: string;
  amount: bigint;
  taker: Address;
  /** Who receives the bought tokens instead of the taker */
  recipient?: Address;
  referrer?: Address;
  slippageBps?: number;
  chain?: "robinhood" | "elysium";
}

export async function getQuote(q: QuoteRequest): Promise<Quote> {
  const u = new URL(`${STOA_API_BASE}/quote`);
  u.searchParams.set("chain", q.chain ?? "robinhood");
  u.searchParams.set("sellToken", q.sellToken);
  u.searchParams.set("buyToken", q.buyToken);
  u.searchParams.set("amount", q.amount.toString());
  u.searchParams.set("taker", q.taker);
  if (q.recipient) u.searchParams.set("recipient", q.recipient);
  if (q.referrer) u.searchParams.set("referrer", q.referrer);
  if (q.slippageBps) u.searchParams.set("slippageBps", String(q.slippageBps));
  const res = await get(u.toString());
  const text = await res.text();
  let body: Partial<Quote> & { error?: string };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new Error(`GET /quote returned non-JSON (HTTP ${res.status})`);
  }
  if (!res.ok || !body.tx) throw new Error(`GET /quote answered HTTP ${res.status}: ${body.error ?? text.slice(0, 200)}`);
  return body as Quote;
}
