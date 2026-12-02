/**
 * The agent: the whole flow in one function.
 *
 *   1. find the service            GET /api/v1/services
 *   2. read the 402 terms          GET /api/v1/services/<id>/call   (price, seller, nonce, EIP-712 domain)
 *   3. payer signs EIP-3009        TransferWithAuthorization — no ETH in the payer
 *   4. relayer submits             USDG.transferWithAuthorization  — relayer pays dust gas
 *   5. call with proof             GET <endpoint>  X-Stoa-Pay: stoa3009:<svc>:<payment>:<block>:<payer>
 *
 * Default is a dry run: steps 1–3 plus every read-only check, nothing submitted.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { EVIDENCE_DIR, MAX_VALID_BEFORE_SECONDS, explorerTxUrl, robinhoodChain } from "./config.js";
import {
  LocalKeySigner,
  buildAuthorization,
  nowSeconds,
  recoverSigner,
  toTypedData,
  typedDataFromJson,
  typedDataToJson,
  type TransferWithAuthorizationTypedData,
} from "./eip3009.js";
import { newRunDir, stamp, writeJson } from "./evidence.js";
import { fmtEth, makePublicClient, runPreflight, submitAuthorization, type PreflightInput } from "./chain.js";
import { buildProofHeader, callService, fetchPaymentRequest, getService, validateTerms } from "./stoa.js";
import type { CallAnswer, Check, ServiceCallResult } from "./types.js";
import { ui } from "./ui.js";

export interface PayOptions {
  serviceId: string;
  token?: string;
  send: boolean;
  validBeforeSeconds: number;
  /** Key of the wallet that signs (holds USDG, needs no ETH). Never written anywhere. */
  payerKey?: Hex;
  /** Key of the wallet that submits and pays gas. Defaults to the payer's key. */
  relayerKey?: Hex;
  /** Payer address when the signature is produced outside this process */
  payerAddress?: Address;
  /** 65-byte signature produced outside this process */
  signature?: Hex;
  /** Reuse the payment request (and typed data) a previous dry run saved */
  resumeDir?: string;
  rpcUrl: string;
  json: boolean;
}

export type PayRunResult =
  | { status: "awaiting-signature"; runDir: string; typedDataPath: string; payer: Address }
  | { status: "dry-run"; runDir: string; checks: Check[] }
  | {
      status: "paid";
      txHash: Hex;
      explorerUrl: string;
      header: string;
      serviceCall: ServiceCallResult;
      evidencePath: string;
      relayer: Address;
      payer: Address;
    };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Calls the service; if Stoa has not indexed the payment yet (402 "not paid yet"), retries briefly. */
async function callWithRetries(
  endpoint: string,
  header: string,
  params: Record<string, string>,
  log: (s: string) => void,
): Promise<ServiceCallResult> {
  let last!: ServiceCallResult;
  for (const delay of [0, 2000, 4000, 8000, 8000, 8000]) {
    if (delay) await sleep(delay);
    last = await callService(endpoint, header, params);
    if (last.ok) return last;
    const why = (last.body as { why?: string } | null)?.why ?? "";
    if (last.status !== 402 || !/not paid yet/i.test(why)) return last;
    log(ui.dim(`  payment not indexed yet (${why}); retrying…`));
  }
  return last;
}

export async function runPay(o: PayOptions): Promise<PayRunResult> {
  const log = (s = "") => {
    if (!o.json) console.log(s);
  };
  let validBeforeSeconds = Math.min(Math.max(o.validBeforeSeconds, 60), MAX_VALID_BEFORE_SECONDS);
  if (validBeforeSeconds !== o.validBeforeSeconds) log(ui.dim(`valid-before clamped to ${validBeforeSeconds}s`));

  // Decide who signs, before touching the network ---------------------------------------------
  if (!o.payerKey && !o.signature && !o.payerAddress) {
    throw new Error(
      "No payer: set PAYER_PRIVATE_KEY (agent wallet holding USDG), or pass --payer <address> to sign externally with tools/sign.html.",
    );
  }

  // 1. Find the service --------------------------------------------------------------------------
  const service = await getService(o.serviceId);
  if (!service) throw new Error(`No Stoa agent service with id "${o.serviceId}" — try \`list\`.`);
  if (!service.active) throw new Error(`Service ${service.id} ("${service.name}") is paused by its seller.`);
  log(ui.bold(service.name) + ui.dim(`  ${service.id} · ${service.category} · ${service.calls} paid calls`));
  log(ui.dim(`  ${service.summary}`));
  log(ui.dim(`  ${service.page ?? service.endpoint}`));

  // 2. Read the 402 terms ------------------------------------------------------------------------
  let answer: CallAnswer;
  let savedTd: TransferWithAuthorizationTypedData | undefined;
  if (o.resumeDir) {
    const termsPath = join(o.resumeDir, "terms.json");
    if (!existsSync(termsPath)) throw new Error(`No terms.json in ${o.resumeDir}`);
    answer = JSON.parse(readFileSync(termsPath, "utf8")) as CallAnswer;
    const tdPath = join(o.resumeDir, "typed-data.json");
    if (existsSync(tdPath)) {
      const saved = JSON.parse(readFileSync(tdPath, "utf8")) as { typedData?: unknown };
      if (saved.typedData) savedTd = typedDataFromJson(saved.typedData);
    }
    log(ui.dim(`  re-using the payment request saved in ${o.resumeDir} (id ${answer.pay.id}, block ${answer.pay.block})`));
  } else {
    answer = await fetchPaymentRequest(o.serviceId);
  }
  const problems = validateTerms(answer, service);
  if (problems.length) {
    throw new Error(`Payment terms differ from what this agent expects — stopping:\n  - ${problems.join("\n  - ")}`);
  }

  // Stoa caps how far ahead validBefore may be; never sign for longer than it allows.
  if (Number.isFinite(answer.x402.maxTimeoutSeconds) && answer.x402.maxTimeoutSeconds > 0) {
    const capped = Math.min(validBeforeSeconds, answer.x402.maxTimeoutSeconds);
    if (capped !== validBeforeSeconds) {
      validBeforeSeconds = capped;
      log(ui.dim(`valid-before capped to Stoa's maxTimeoutSeconds: ${validBeforeSeconds}s`));
    }
  }

  const runDir = newRunDir(`${o.serviceId}${o.send ? "-live" : "-dry"}`);
  log();
  log(ui.bold("Payment request (402 terms)"));
  log(`    ${ui.dim("price".padEnd(16))} ${answer.pay.amount} ${answer.pay.token} (${answer.x402.maxAmountRequired} base units)`);
  log(`    ${ui.dim("to (seller)".padEnd(16))} ${answer.x402.payTo}`);
  log(`    ${ui.dim("network".padEnd(16))} ${answer.x402.network} · asset ${answer.x402.asset}`);
  log(`    ${ui.dim("payment id".padEnd(16))} ${answer.pay.id}`);
  log(`    ${ui.dim("request block".padEnd(16))} ${answer.pay.block}`);
  log(`    ${ui.dim("nonce".padEnd(16))} ${answer.x402.nonce}`);
  log(`    ${ui.dim("EIP-712 domain".padEnd(16))} ${answer.x402.sign.domain.name} / ${answer.x402.sign.domain.version} / chainId ${answer.x402.sign.domain.chainId}`);

  // 3. Payer signs (or we stop and hand the payload to an external wallet) ----------------------
  let td: TransferWithAuthorizationTypedData;
  let payer: Address;
  let signature: Hex | undefined;

  if (savedTd) {
    td = savedTd;
    payer = savedTd.message.from;
  } else {
    if (o.signature && !o.payerAddress && !o.payerKey) {
      throw new Error("--signature needs --payer <address> (or a saved typed-data.json via --resume).");
    }
    payer = o.payerKey ? new LocalKeySigner(o.payerKey).address : o.payerAddress!;
    const authorization = buildAuthorization(answer, payer, validBeforeSeconds);
    td = toTypedData(answer, authorization);
  }
  if (td.message.to.toLowerCase() !== answer.x402.payTo.toLowerCase() || td.message.nonce !== answer.x402.nonce) {
    throw new Error("Saved typed data does not match the saved payment terms (payTo/nonce). Start a fresh run.");
  }
  payer = td.message.from;

  writeJson(runDir, "terms.json", answer);
  const tdPath = writeJson(runDir, "typed-data.json", { typedData: typedDataToJson(td) });
  log();
  log(ui.bold("EIP-3009 authorization"));
  const auth = td.message;
  log(`    ${ui.dim("from (payer)".padEnd(16))} ${auth.from}`);
  log(`    ${ui.dim("to (seller)".padEnd(16))} ${auth.to}`);
  log(`    ${ui.dim("value".padEnd(16))} ${auth.value} base units (${answer.pay.amount} USDG)`);
  log(`    ${ui.dim("validAfter".padEnd(16))} ${auth.validAfter}`);
  log(`    ${ui.dim("validBefore".padEnd(16))} ${auth.validBefore} (in ${Number(auth.validBefore - nowSeconds())}s)`);
  log(`    ${ui.dim("nonce".padEnd(16))} ${auth.nonce}`);
  log(`    ${ui.dim("typed data".padEnd(16))} ${tdPath}`);

  if (o.signature) {
    signature = o.signature;
    const recovered = await recoverSigner(td, signature);
    if (recovered.toLowerCase() !== payer.toLowerCase()) {
      throw new Error(`Signature recovers to ${recovered}, not the payer ${payer}. Refusing to use it.`);
    }
    log(`    ${ui.dim("signature".padEnd(16))} provided externally, recovers to the payer ✔`);
  } else if (o.payerKey) {
    signature = await new LocalKeySigner(o.payerKey).sign(td);
    log(`    ${ui.dim("signature".padEnd(16))} ${signature.slice(0, 20)}… (signed in-process with PAYER_PRIVATE_KEY)`);
  } else {
    log();
    log(ui.yellow("The payer signs outside this process. Nothing was signed here."));
    log(`  1. Open tools/sign.html and paste ${tdPath} (or sign it with any EIP-712 wallet).`);
    log(`  2. Re-run:  npm run pay -- --service ${o.serviceId} --resume ${runDir} --signature <0x…>${o.send ? " --send" : ""}`);
    log(ui.dim(`  The authorization is valid for ${validBeforeSeconds}s; after that, start a fresh run (new nonce).`));
    return { status: "awaiting-signature", runDir, typedDataPath: tdPath, payer };
  }

  // Preflight: read-only checks, including a free eth_call of the signed authorization -----------
  const relayerKey = o.relayerKey ?? o.payerKey;
  const relayerAddress = relayerKey ? privateKeyToAccount(relayerKey).address : undefined;
  const checks = await runPreflight({
    td,
    signature,
    relayerAddress,
    rpcUrl: o.rpcUrl,
    sending: o.send,
  } satisfies PreflightInput);
  const blocking = checks.filter((c) => c.required && !c.ok);

  log();
  log(ui.bold("Preflight (read-only)"));
  for (const ch of checks) {
    const mark = ch.ok ? ui.green("✔") : ch.required ? ui.red("✘") : ui.yellow("!");
    log(`  ${mark} ${ch.label}${ch.required ? "" : ui.dim(" (advisory)")}`);
    log(`      ${ui.dim(ch.detail)}`);
  }
  writeJson(runDir, "checks.json", checks);

  if (!o.send) {
    log();
    if (blocking.length) {
      log(ui.yellow(`Dry run: ${blocking.length} required check(s) failed — fix these before --send.`));
    } else {
      log(ui.green("Dry run OK.") + ` Nothing was submitted. Re-run with --send to pay ${answer.pay.amount} USDG and call the service.`);
      if (relayerAddress && relayerAddress.toLowerCase() !== payer.toLowerCase()) {
        log(`  Payer ${payer} needs ${answer.pay.amount} USDG and ${ui.bold("no ETH")}; relayer ${relayerAddress} pays the gas.`);
      }
    }
    log(ui.dim(`  artifacts: ${runDir}`));
    return { status: "dry-run", runDir, checks };
  }

  // 4. Relayer submits ---------------------------------------------------------------------------
  if (!relayerKey) throw new Error("--send needs RELAYER_PRIVATE_KEY (the wallet that pays gas), or PAYER_PRIVATE_KEY to self-submit.");
  if (blocking.length) throw new Error(`Refusing to send: ${blocking.map((b) => b.label).join("; ")}.`);
  const relayerAccount = privateKeyToAccount(relayerKey);
  const relayer = createWalletClient({ account: relayerAccount, chain: robinhoodChain, transport: http(o.rpcUrl) });
  const publicClient = makePublicClient();
  const relayerEth = await publicClient.getBalance({ address: relayerAccount.address });
  log();
  log(ui.bold("Submitting via relayer"));
  log(`    ${ui.dim("relayer".padEnd(16))} ${relayerAccount.address} (${fmtEth(relayerEth)} ETH for gas)`);
  log(`    ${ui.dim("payer ETH".padEnd(16))} not needed — the payer only signed`);
  const submission = await submitAuthorization(relayer, relayerAccount, publicClient, td, signature);
  log(`    ${ui.green("✔")} ${submission.explorerUrl}`);
  log(`    ${ui.dim("tx".padEnd(16))} ${submission.txHash}  (block ${submission.blockNumber}, gas ${submission.gasUsed})`);

  // 5. Call the service with the proof header --------------------------------------------------
  const header = buildProofHeader(answer, payer);
  const params: Record<string, string> = {};
  if (o.token) params.token = o.token;
  log();
  log(ui.bold("Calling the service"));
  log(`    ${ui.dim("GET".padEnd(16))} ${answer.service.endpoint}${o.token ? `?token=${o.token}` : ""}`);
  log(`    ${ui.dim("X-Stoa-Pay".padEnd(16))} ${header}`);
  const serviceCall = await callWithRetries(answer.service.endpoint, header, params, log);
  const preview = serviceCall.text;
  log(`    ${serviceCall.ok ? ui.green(`HTTP ${serviceCall.status}`) : ui.red(`HTTP ${serviceCall.status}`)}`);
  log(ui.dim(preview.length > 2000 ? preview.slice(0, 2000) + " …" : preview));

  const evidenceName = `${stamp()}-${o.serviceId}-live.json`;
  const evidence = {
    bounty: "Pay a Stoa agent service gaslessly with USDG — Stoa × Nomad",
    generatedAt: new Date().toISOString(),
    chain: { name: "Robinhood Chain", id: robinhoodChain.id, network: answer.x402.network },
    service: {
      id: service.id,
      name: service.name,
      endpoint: service.endpoint,
      seller: answer.x402.payTo,
      priceUsdg: answer.pay.amount,
    },
    payer,
    relayer: relayerAccount.address,
    authorization: {
      scheme: "EIP-3009 TransferWithAuthorization (x402 exact)",
      valueBaseUnits: auth.value.toString(),
      validAfter: auth.validAfter.toString(),
      validBefore: auth.validBefore.toString(),
      paymentId: answer.pay.id,
      requestBlock: answer.pay.block,
    },
    payment: {
      txHash: submission.txHash,
      blockNumber: submission.blockNumber?.toString(),
      gasUsed: submission.gasUsed?.toString(),
      explorerUrl: submission.explorerUrl,
    },
    proofHeader: header,
    serviceCall: { url: serviceCall.url, status: serviceCall.status, ok: serviceCall.ok, body: serviceCall.body },
    checks,
  };
  const evPath = writeJson(EVIDENCE_DIR, evidenceName, evidence);
  writeJson(runDir, "result.json", { serviceCall, submission, header });

  log();
  log(ui.bold("Hand-in summary"));
  log(`    ${ui.dim("tx hash".padEnd(16))} ${submission.txHash}`);
  log(`    ${ui.dim("explorer".padEnd(16))} ${explorerTxUrl(submission.txHash)}`);
  log(`    ${ui.dim("service result".padEnd(16))} ${serviceCall.ok ? "OK" : `HTTP ${serviceCall.status}`}`);
  log(`    ${ui.dim("evidence".padEnd(16))} ${evPath}`);
  log(`    ${ui.dim("full run".padEnd(16))} ${runDir}`);
  if (!serviceCall.ok) {
    log(ui.yellow("\nThe payment went through but the service did not answer 200. One payment buys one call; a retry needs a new payment."));
  }

  return {
    status: "paid",
    txHash: submission.txHash,
    explorerUrl: submission.explorerUrl,
    header,
    serviceCall,
    evidencePath: evPath,
    relayer: relayerAccount.address,
    payer,
  };
}
