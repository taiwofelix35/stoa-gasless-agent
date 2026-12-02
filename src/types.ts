/**
 * Types for the Stoa agent-services API and the x402 / EIP-3009 payment terms.
 * Shapes were taken from live responses of https://stoadex.com/api/v1 (see docs/PROTOCOL.md).
 */
import type { Address, Hex, TypedDataDomain } from "viem";

/** One entry of GET /api/v1/services */
export interface Service {
  id: string;
  name: string;
  summary: string;
  category: string;
  endpoint: string;
  docs?: string;
  /** Human price per call, e.g. "0.01" (USDG) */
  price: string;
  createdAt: number;
  calls: number;
  lockedStoa: number;
  active: boolean;
  /** The seller's wallet — where the payment must go */
  wallet: Address;
  page?: string;
  buy?: string;
}

export interface ServicesResponse {
  services: Service[];
  how: string;
  note: string;
}

/** The x402-flavoured payment terms inside a /call answer */
export interface X402Terms {
  x402Version: number;
  scheme: string;
  network: string;
  asset: Address;
  payTo: Address;
  /** Price in USDG base units (6 decimals): "10000" = 0.01 USDG */
  maxAmountRequired: string;
  resource: string;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string };
  /** bytes32 nonce issued by Stoa for this payment request */
  nonce: Hex;
  sign: {
    domain: TypedDataDomain;
    primaryType: string;
    message: Record<string, string>;
  };
  submit: string;
  /** Proof header template with a "<payer address>" placeholder */
  header: Record<string, string>;
}

/** GET /api/v1/services/<id>/call */
export interface CallAnswer {
  service: { id: string; name: string; endpoint: string; price: string; wallet: Address };
  pay: {
    link: string;
    amount: string;
    token: string;
    to: Address;
    id: string;
    /** Robinhood Chain block at which the request was created (Stoa scans from here) */
    block: number;
  };
  then: { method: string; header: Record<string, string>; note: string };
  x402: X402Terms;
  note?: string;
}

/** GET /api/v1/services/verify */
export interface VerifyAnswer {
  paid: boolean;
  accept?: boolean;
  used?: boolean;
  why?: string;
  error?: string;
}

export interface ServiceCallResult {
  url: string;
  status: number;
  ok: boolean;
  body: unknown;
  text: string;
}

/** One preflight check */
export interface Check {
  id: string;
  label: string;
  ok: boolean;
  /** A failing required check blocks --send */
  required: boolean;
  detail: string;
}
