/**
 * Robinhood Chain side: read-only preflight checks (chain id, domain separator,
 * balances, nonce state, and a free eth_call of the real authorization) plus the
 * relayer's submission of USDG.transferWithAuthorization.
 */
import {
  CHAIN_ID,
  EXPLORER_URL,
  USDG,
  USDG_ABI,
  robinhoodChain,
} from "./config.js";
import {
  createPublicClient,
  encodeFunctionData,
  hashStruct,
  http,
  isAddress,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { splitSignature, type Authorization, type TransferWithAuthorizationTypedData } from "./eip3009.js";
import type { Check } from "./types.js";

export function makePublicClient(): PublicClient {
  return createPublicClient({ chain: robinhoodChain, transport: http() });
}

export type UsdgError = "InsufficientFunds" | "InvalidSignature" | "AuthorizationExpired" | "AuthorizationUsed";

/** USDG revert selectors observed on Robinhood Chain 4663 (decoded from live eth_call probes) */
export const USDG_ERRORS: Record<string, UsdgError> = {
  "0x356680b7": "InsufficientFunds",
  "0x8baa579f": "InvalidSignature",
  "0x0f05f5bf": "AuthorizationExpired",
  "0x18b980b2": "AuthorizationUsed",
};

export type Simulation =
  | { kind: "success" }
  | { kind: UsdgError | "unknown"; data: Hex; message?: string };

interface JsonRpcError {
  code: number;
  message: string;
  data?: string | { data?: string };
}

/**
 * Runs the exact calldata the relayer would send, as a free eth_call. A revert
 * with InsufficientFunds means the signature is valid and only the payer's USDG
 * is short; InvalidSignature means the encoding or key is wrong.
 */
export async function simulateAuthorization(
  rpcUrl: string,
  td: TransferWithAuthorizationTypedData,
  signature: Hex,
  relayer: Address,
): Promise<Simulation> {
  const auth = td.message;
  const { v, r, s } = splitSignature(signature);
  const data = encodeFunctionData({
    abi: USDG_ABI,
    functionName: "transferWithAuthorization",
    args: [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, v, r, s],
  });
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_call",
      params: [{ from: relayer, to: USDG.address, data }, "latest"],
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json()) as { result?: string; error?: JsonRpcError };
  if (json.result !== undefined) return { kind: "success" };
  const err = json.error;
  const raw = typeof err?.data === "string" ? err.data : err?.data?.data;
  const selector = (raw ?? "").slice(0, 10).toLowerCase();
  const name: UsdgError | undefined = USDG_ERRORS[selector];
  if (name) return { kind: name, data: (raw ?? "0x") as Hex };
  return { kind: "unknown", data: (raw ?? "0x") as Hex, message: err?.message };
}

export interface PreflightInput {
  td: TransferWithAuthorizationTypedData;
  signature?: Hex;
  relayerAddress?: Address;
  rpcUrl: string;
  /** When true, a simulation that would revert (even just InsufficientFunds) blocks the run. */
  sending: boolean;
}

export const fmtUsdg = (base: bigint) => (Number(base) / 10 ** USDG.decimals).toFixed(USDG.decimals);
export const fmtEth = (wei: bigint) => (Number(wei) / 1e18).toFixed(8);

/** Read-only checks. `required` ones must pass before the relayer spends gas. */
export async function runPreflight(input: PreflightInput): Promise<Check[]> {
  const client = makePublicClient();
  const auth = input.td.message;
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);

  const chainId = await client.getChainId();
  add({
    id: "chain",
    label: "RPC is Robinhood Chain",
    ok: chainId === CHAIN_ID,
    required: true,
    detail: `chainId ${chainId} (expected ${CHAIN_ID}) via ${input.rpcUrl}`,
  });

  const onchainDomain = (await client.readContract({
    address: USDG.address as Address,
    abi: USDG_ABI,
    functionName: "DOMAIN_SEPARATOR",
  })) as Hex;
  const d = input.td.domain;
  const computedDomain = hashStruct({
    data: {
      name: String(d.name),
      version: String(d.version),
      chainId: BigInt(d.chainId ?? 0),
      verifyingContract: d.verifyingContract ?? "0x",
    },
    primaryType: "EIP712Domain",
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
    },
  });
  add({
    id: "domain",
    label: "EIP-712 domain matches USDG.DOMAIN_SEPARATOR()",
    ok:
      onchainDomain.toLowerCase() === computedDomain.toLowerCase() &&
      d.verifyingContract?.toLowerCase() === USDG.address.toLowerCase(),
    required: true,
    detail: `on-chain ${onchainDomain}`,
  });

  add({
    id: "payee",
    label: "Payer is not the seller",
    ok: auth.from.toLowerCase() !== auth.to.toLowerCase(),
    required: true,
    detail: `from ${auth.from} → to ${auth.to}`,
  });

  const used = (await client.readContract({
    address: USDG.address as Address,
    abi: USDG_ABI,
    functionName: "authorizationState",
    args: [auth.from, auth.nonce],
  })) as boolean;
  add({
    id: "nonce",
    label: "Nonce not used before",
    ok: !used,
    required: true,
    detail: `authorizationState(payer, nonce) = ${used}`,
  });

  const payerUsdg = (await client.readContract({
    address: USDG.address as Address,
    abi: USDG_ABI,
    functionName: "balanceOf",
    args: [auth.from],
  })) as bigint;
  add({
    id: "payer-usdg",
    label: "Payer holds enough USDG",
    ok: payerUsdg >= auth.value,
    required: true,
    detail: `${fmtUsdg(payerUsdg)} USDG ≥ price ${fmtUsdg(auth.value)} USDG`,
  });

  const ttl = Number(auth.validBefore) - Math.floor(Date.now() / 1000);
  add({
    id: "window",
    label: "Authorization window still open",
    ok: ttl > 0,
    required: true,
    detail: `validBefore in ${ttl}s`,
  });

  if (input.relayerAddress) {
    const relayerEth = await client.getBalance({ address: input.relayerAddress });
    add({
      id: "relayer-eth",
      label: "Relayer has ETH for gas",
      ok: relayerEth > 0n,
      required: input.sending,
      detail: `${input.relayerAddress} holds ${fmtEth(relayerEth)} ETH`,
    });
  }

  if (input.signature) {
    const sim = await simulateAuthorization(input.rpcUrl, input.td, input.signature, input.relayerAddress ?? auth.from);
    const hardError =
      sim.kind === "InvalidSignature" || sim.kind === "AuthorizationExpired" || sim.kind === "AuthorizationUsed" || sim.kind === "unknown";
    const ok = input.sending ? sim.kind === "success" : sim.kind === "success" || sim.kind === "InsufficientFunds";
    add({
      id: "simulate",
      label: "eth_call of the signed authorization (free)",
      ok,
      required: input.sending || hardError,
      detail:
        sim.kind === "success"
          ? "would succeed"
          : sim.kind === "InsufficientFunds"
            ? "signature valid; reverts only with InsufficientFunds (payer not funded yet)"
            : `${sim.kind}${sim.message ? ` (${sim.message})` : ""} ${sim.data}`,
    });
  }

  return checks;
}

export interface Submission {
  txHash: Hex;
  blockNumber: bigint | null;
  gasUsed: bigint | null;
  explorerUrl: string;
}

/** Relayer submits the signed authorization and pays the gas. Payer spends no ETH. */
export async function submitAuthorization(
  relayer: WalletClient,
  account: Account,
  publicClient: PublicClient,
  td: TransferWithAuthorizationTypedData,
  signature: Hex,
): Promise<Submission> {
  const auth = td.message;
  const { v, r, s } = splitSignature(signature);
  const txHash = await relayer.writeContract({
    address: USDG.address as Address,
    abi: USDG_ABI,
    functionName: "transferWithAuthorization",
    args: [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, v, r, s],
    chain: robinhoodChain,
    account,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 120_000 });
  if (receipt.status !== "success") {
    throw new Error(`Transaction ${txHash} reverted (status ${receipt.status}) — see ${EXPLORER_URL}/tx/${txHash}`);
  }
  return {
    txHash,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed,
    explorerUrl: `${EXPLORER_URL}/tx/${txHash}`,
  };
}

export const isValidAddress = (a: string): a is Address => isAddress(a, { strict: false });

export interface WalletBalances {
  address: Address;
  eth: bigint;
  usdg: bigint;
}

/** ETH and USDG balances of one address (read-only) */
export async function getWalletBalances(client: PublicClient, address: Address): Promise<WalletBalances> {
  const [eth, usdg] = await Promise.all([
    client.getBalance({ address }),
    client.readContract({ address: USDG.address as Address, abi: USDG_ABI, functionName: "balanceOf", args: [address] }) as Promise<bigint>,
  ]);
  return { address, eth, usdg };
}

export interface SentTransaction {
  txHash: Hex;
  blockNumber: bigint | null;
  gasUsed: bigint | null;
  explorerUrl: string;
}

/** Sends a ready-made transaction (e.g. Stoa's quote `tx`) from the relayer, after a free eth_call. */
export async function sendFromRelayer(
  relayer: WalletClient,
  account: Account,
  publicClient: PublicClient,
  tx: { to: Address; value: bigint; data: Hex },
): Promise<SentTransaction> {
  const gas = await publicClient.estimateGas({ account, to: tx.to, value: tx.value, data: tx.data });
  const txHash = await relayer.sendTransaction({ account, to: tx.to, value: tx.value, data: tx.data, gas: gas, chain: robinhoodChain });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 120_000 });
  if (receipt.status !== "success") {
    throw new Error(`Transaction ${txHash} reverted (status ${receipt.status}) — see ${EXPLORER_URL}/tx/${txHash}`);
  }
  return { txHash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed, explorerUrl: `${EXPLORER_URL}/tx/${txHash}` };
}
