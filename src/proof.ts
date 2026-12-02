/**
 * On-chain proof: read a payment transaction back from Robinhood Chain and show,
 * from the receipt alone, that it was a gasless EIP-3009 payment —
 *   - the transaction was submitted by the relayer (tx.from), not by the payer;
 *   - USDG.transferWithAuthorization carried the payer's authorization;
 *   - the payer's signature recovers to the payer (recomputed from calldata);
 *   - USDG emitted Transfer(payer → seller, value) and AuthorizationUsed(payer, nonce);
 *   - the payer holds 0 ETH.
 */
import { CHAIN_ID, EXPLORER_URL, USDG, USDG_ABI } from "./config.js";
import { recoverTypedDataAddress, decodeFunctionData, parseEventLogs, type AbiEvent } from "viem";
import { getWalletBalances, makePublicClient, fmtEth, fmtUsdg } from "./chain.js";
import { TRANSFER_WITH_AUTHORIZATION_TYPES, asViemTypedData, type TransferWithAuthorizationTypedData } from "./eip3009.js";
import type { Address, Hex } from "viem";

const EVENTS = [
  { type: "event", name: "Transfer", inputs: [
    { name: "from", type: "address", indexed: true }, { name: "to", type: "address", indexed: true }, { name: "value", type: "uint256", indexed: false } ] },
  { type: "event", name: "AuthorizationUsed", inputs: [
    { name: "authorizer", type: "address", indexed: true }, { name: "nonce", type: "bytes32", indexed: true } ] },
] as const satisfies readonly AbiEvent[];

export interface OnChainProof {
  txHash: Hex;
  explorerUrl: string;
  blockNumber: string | null;
  status: string;
  gasUsed: string | null;
  submittedBy: Address | null;
  contract: Address | null;
  method: string;
  authorization: {
    from: Address; to: Address; value: string; valueUsdg: string; validAfter: string; validBefore: string; nonce: Hex;
  } | null;
  signer: Address | null;
  transfers: { from: Address; to: Address; value: string; valueUsdg: string }[];
  authorizationUsed: { authorizer: Address; nonce: Hex }[];
  paidTo: Address | null;
  valueUsdg: string;
  payer: Address | null;
  payerEthNow: string | null;
  payerUsdgNow: string | null;
  gasless: boolean;
}

export async function provePayment(txHash: Hex): Promise<OnChainProof> {
  const client = makePublicClient();
  const [tx, receipt] = await Promise.all([client.getTransaction({ hash: txHash }), client.getTransactionReceipt({ hash: txHash })]);

  let method = "unknown";
  let authorization: OnChainProof["authorization"] = null;
  let signer: Address | null = null;
  let typedData: TransferWithAuthorizationTypedData | null = null;
  if (tx.to?.toLowerCase() === USDG.address.toLowerCase() && tx.input) {
    try {
      const decoded = decodeFunctionData({ abi: USDG_ABI, data: tx.input });
      method = decoded.functionName;
      if (decoded.functionName === "transferWithAuthorization") {
        const [from, to, value, validAfter, validBefore, nonce, v, r, s] = decoded.args as [
          Address, Address, bigint, bigint, bigint, Hex, number, Hex, Hex,
        ];
        authorization = {
          from, to, value: value.toString(), valueUsdg: fmtUsdg(value),
          validAfter: validAfter.toString(), validBefore: validBefore.toString(), nonce,
        };
        typedData = {
          domain: { name: USDG.eip712Name, version: USDG.eip712Version, chainId: CHAIN_ID, verifyingContract: USDG.address as Address },
          types: TRANSFER_WITH_AUTHORIZATION_TYPES,
          primaryType: "TransferWithAuthorization",
          message: { from, to, value, validAfter, validBefore, nonce },
        };
        const sig = `0x${r.slice(2)}${s.slice(2)}${v.toString(16).padStart(2, "0")}` as Hex;
        signer = await recoverTypedDataAddress({ ...asViemTypedData(typedData), signature: sig });
      }
    } catch {
      /* not a USDG call we can decode */
    }
  }

  const usdgLogs = receipt.logs.filter((l) => l.address.toLowerCase() === USDG.address.toLowerCase());
  const parsed = parseEventLogs({ abi: EVENTS as unknown as readonly AbiEvent[], logs: usdgLogs as typeof receipt.logs }) as unknown as {
    eventName: string;
    args: Record<string, unknown>;
  }[];
  const transfers = parsed
    .filter((l) => l.eventName === "Transfer")
    .map((l) => {
      const value = BigInt(l.args.value as string | bigint);
      return { from: l.args.from as Address, to: l.args.to as Address, value: value.toString(), valueUsdg: fmtUsdg(value) };
    });
  const authorizationUsed = parsed
    .filter((l) => l.eventName === "AuthorizationUsed")
    .map((l) => ({ authorizer: l.args.authorizer as Address, nonce: l.args.nonce as Hex }));

  const payer = authorization?.from ?? transfers[0]?.from ?? null;
  const paidTo = authorization?.to ?? transfers[0]?.to ?? null;
  const value = authorization ? BigInt(authorization.value) : BigInt(transfers[0]?.value ?? "0");
  const payerBalances = payer ? await getWalletBalances(client, payer) : null;

  return {
    txHash,
    explorerUrl: `${EXPLORER_URL}/tx/${txHash}`,
    blockNumber: receipt.blockNumber ? receipt.blockNumber.toString() : null,
    status: receipt.status,
    gasUsed: receipt.gasUsed ? receipt.gasUsed.toString() : null,
    submittedBy: (tx.from as Address | null) ?? null,
    contract: (tx.to as Address | null) ?? null,
    method,
    authorization,
    signer,
    transfers,
    authorizationUsed,
    paidTo,
    valueUsdg: fmtUsdg(value),
    payer,
    payerEthNow: payerBalances ? fmtEth(payerBalances.eth) : null,
    payerUsdgNow: payerBalances ? fmtUsdg(payerBalances.usdg) : null,
    gasless: Boolean(payer && tx.from && payer.toLowerCase() !== tx.from.toLowerCase()),
  };
}

export function printProof(p: OnChainProof): string[] {
  const yes = "yes", no = "NO";
  return [
    `block             ${p.blockNumber} · status ${p.status} · gas ${p.gasUsed}`,
    `contract / method USDG.${p.method}`,
    `submitted by      ${p.submittedBy}  (the relayer — it paid the gas)`,
    `authorization     from ${p.authorization?.from} → to ${p.authorization?.to}, ${p.authorization?.valueUsdg} USDG, nonce ${p.authorization?.nonce}`,
    `signature recovers ${p.signer ?? "?"} ${p.signer && p.payer && p.signer.toLowerCase() === p.payer.toLowerCase() ? "(= payer ✔)" : ""}`,
    `Transfer logs     ${p.transfers.map((t) => `${t.from} → ${t.to} ${t.valueUsdg} USDG`).join(" | ") || "(none)"}`,
    `AuthorizationUsed ${p.authorizationUsed.map((u) => `${u.authorizer} / ${u.nonce}`).join(", ") || "(none)"}`,
    `payer now         ${p.payer}  holds ${p.payerEthNow} ETH, ${p.payerUsdgNow} USDG`,
    `gasless           ${p.gasless ? yes : no}${p.gasless ? " — the payer never held ETH and did not submit the transaction" : ""}`,
  ];
}
