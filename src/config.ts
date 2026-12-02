/**
 * Constants: Robinhood Chain, USDG, Stoa API, and the file layout for run artifacts.
 */
import { defineChain, parseAbi } from "viem";
import { env, loadDotEnv } from "./env.js";

loadDotEnv();

export const CHAIN_ID = 4663;
export const NETWORK = `eip155:${CHAIN_ID}`;

export const USDG = {
  address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  decimals: 6,
  /** USDG's EIP-712 domain (verified against the contract's DOMAIN_SEPARATOR on chain 4663) */
  eip712Name: "Global Dollar",
  eip712Version: "1",
} as const;

export const STOA_API_BASE = env("STOA_API_BASE") ?? "https://stoadex.com/api/v1";
export const RH_RPC_URL = env("RH_RPC_URL") ?? "https://rpc.mainnet.chain.robinhood.com";
export const EXPLORER_URL = env("RH_EXPLORER_URL") ?? "https://robinhoodchain.blockscout.com";

export const robinhoodChain = defineChain({
  id: CHAIN_ID,
  name: "Robinhood Chain",
  nativeCurrency: { decimals: 18, name: "Ether", symbol: "ETH" },
  rpcUrls: { default: { http: [RH_RPC_URL] } },
  blockExplorers: { default: { name: "Blockscout", url: EXPLORER_URL } },
});

/** Stoa's own example listing ("Stoa trade brief (example)"), 0.01 USDG per call */
export const DEFAULT_SERVICE_ID = env("STOA_SERVICE_ID") ?? "ed1bd215";
/** Default token for the example brief endpoint: $STOA */
export const DEFAULT_BRIEF_TOKEN = "0x13E6993417616De724F2b337D65063f229e96718";

/** EIP-3009 authorizations may be valid for at most one hour (Stoa's maxTimeoutSeconds) */
export const MAX_VALID_BEFORE_SECONDS = 3600;
export const DEFAULT_VALID_BEFORE_SECONDS = 1800;

export const RUNS_DIR = "runs";
export const EVIDENCE_DIR = "evidence";

export const REQUEST_TIMEOUT_MS = 20_000;

export const USDG_ABI = parseAbi([
  "function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function authorizationUsed(address authorizer, bytes32 nonce) view returns (bool)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function balanceOf(address account) view returns (uint256)",
  "function transfer(address to, uint256 value) returns (bool)",
]);

export const explorerTxUrl = (txHash: string) => `${EXPLORER_URL}/tx/${txHash}`;
export const explorerAddressUrl = (address: string) => `${EXPLORER_URL}/address/${address}`;
