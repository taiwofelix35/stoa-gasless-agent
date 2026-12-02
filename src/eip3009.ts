/**
 * EIP-3009 TransferWithAuthorization: build the EIP-712 payload from Stoa's
 * payment terms, sign it (local key or an externally produced signature), and
 * split a 65-byte signature into v/r/s for the contract call.
 *
 * The payer only signs. It never needs ETH: the relayer submits.
 */
import { privateKeyToAccount } from "viem/accounts";
import {
  getAddress,
  recoverTypedDataAddress,
  type Address,
  type Hex,
  type TypedDataDefinition,
} from "viem";
import type { CallAnswer } from "./types.js";

export const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** The exact EIP-712 payload the payer signs */
export interface TransferWithAuthorizationTypedData {
  domain: { name: string; version: string; chainId: number; verifyingContract: Address };
  types: typeof TRANSFER_WITH_AUTHORIZATION_TYPES;
  primaryType: "TransferWithAuthorization";
  message: Authorization;
}

/** viem's generic parameter type (used only to talk to its sign/recover helpers) */
export const asViemTypedData = (td: TransferWithAuthorizationTypedData) => td as unknown as TypedDataDefinition;

export interface Authorization {
  from: Address;
  to: Address;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
}

export function nowSeconds(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

/** The authorization to sign: exactly the price, to the seller, with Stoa's nonce. */
export function buildAuthorization(answer: CallAnswer, payer: Address, validBeforeSeconds: number): Authorization {
  const x = answer.x402;
  return {
    from: payer,
    to: x.payTo,
    value: BigInt(x.maxAmountRequired),
    validAfter: 0n,
    validBefore: nowSeconds() + BigInt(validBeforeSeconds),
    nonce: x.nonce,
  };
}

export function toTypedData(answer: CallAnswer, auth: Authorization): TransferWithAuthorizationTypedData {
  const { domain } = answer.x402.sign;
  return {
    domain: {
      name: String(domain.name),
      version: String(domain.version),
      chainId: Number(domain.chainId),
      verifyingContract: String(domain.verifyingContract) as Address,
    },
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: "TransferWithAuthorization",
    message: auth,
  };
}

/** JSON-safe view for files and consoles (bigint -> string) */
export function typedDataToJson(td: TransferWithAuthorizationTypedData): unknown {
  return JSON.parse(
    JSON.stringify(td, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
  );
}

/**
 * Rebuilds typed data from a JSON file (saved by a dry run) with proper types:
 * uint256 fields back to bigint, addresses checksummed. Throws on a bad shape.
 */
export function typedDataFromJson(input: unknown): TransferWithAuthorizationTypedData {
  const td = input as { domain?: Record<string, unknown>; message?: Record<string, unknown>; primaryType?: string };
  const m = td?.message;
  const d = td?.domain;
  if (!m || !d || td.primaryType !== "TransferWithAuthorization") {
    throw new Error("typed-data.json is not a TransferWithAuthorization payload");
  }
  const toBigInt = (v: unknown, what: string): bigint => {
    try {
      return BigInt(v as string | number | bigint);
    } catch {
      throw new Error(`typed-data.json: ${what} is not an integer`);
    }
  };
  return {
    domain: {
      name: String(d.name),
      version: String(d.version),
      chainId: Number(d.chainId),
      verifyingContract: getAddress(String(d.verifyingContract)),
    },
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: "TransferWithAuthorization",
    message: {
      from: getAddress(String(m.from)),
      to: getAddress(String(m.to)),
      value: toBigInt(m.value, "value"),
      validAfter: toBigInt(m.validAfter, "validAfter"),
      validBefore: toBigInt(m.validBefore, "validBefore"),
      nonce: String(m.nonce) as Hex,
    },
  };
}

export interface Signer {
  readonly kind: "local-key" | "provided-signature";
  readonly address: Address;
  sign(td: TransferWithAuthorizationTypedData): Promise<Hex>;
}

/** Signs with a private key held in process memory (from the environment). */
export class LocalKeySigner implements Signer {
  readonly kind = "local-key" as const;
  readonly address: Address;
  #account: ReturnType<typeof privateKeyToAccount>;

  constructor(privateKey: Hex) {
    this.#account = privateKeyToAccount(privateKey);
    this.address = this.#account.address;
  }

  async sign(td: TransferWithAuthorizationTypedData): Promise<Hex> {
    return this.#account.signTypedData(asViemTypedData(td));
  }
}

/** A signature produced elsewhere (hardware wallet, browser wallet, cast…) for this exact payload. */
export class ProvidedSignatureSigner implements Signer {
  readonly kind = "provided-signature" as const;
  constructor(readonly address: Address, private signature: Hex) {}

  async sign(): Promise<Hex> {
    return this.signature;
  }
}

export function splitSignature(signature: Hex): { v: number; r: Hex; s: Hex } {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new Error("Signature must be 0x + 65 bytes (130 hex characters)");
  }
  const hex = signature.slice(2);
  const r = `0x${hex.slice(0, 64)}` as Hex;
  const s = `0x${hex.slice(64, 128)}` as Hex;
  let v = Number.parseInt(hex.slice(128, 130), 16);
  if (v < 27) v += 27;
  return { v, r, s };
}

/** Who signed this payload? Used to make sure an external signature really belongs to the payer. */
export async function recoverSigner(td: TransferWithAuthorizationTypedData, signature: Hex): Promise<Address> {
  return recoverTypedDataAddress({ ...asViemTypedData(td), signature });
}
