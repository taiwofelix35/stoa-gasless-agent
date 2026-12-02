/**
 * Command-line interface (Node's built-in parseArgs; no extra dependencies).
 *
 *   npm run list
 *   npm run terms  -- --service ed1bd215
 *   npm run pay    -- --service ed1bd215 [--token 0x…] [--send]
 *   npm run verify -- --service ed1bd215 --pay stoa3009:…
 *   npm run balances                      # relayer ETH, payer ETH + USDG
 *   npm run fund  -- --eth 0.001 [--send] # relayer swaps ETH → USDG straight into the payer
 */
import { privateKeyToAccount } from "viem/accounts";
import { parseArgs } from "node:util";
import { encodeFunctionData, formatUnits, parseEther, parseUnits, type Address, type Hex } from "viem";
import { USDG_ABI } from "./config.js";
import { runPay, type PayRunResult } from "./agent.js";
import { BOUNTY_SLUG, BOUNTY_URL, enterMessage, postNomad, submitMessage } from "./nomad.js";
import {
  getWalletBalances,
  isValidAddress,
  makePublicClient,
  fmtEth,
  fmtUsdg,
  sendFromRelayer,
} from "./chain.js";
import {
  DEFAULT_BRIEF_TOKEN,
  DEFAULT_SERVICE_ID,
  DEFAULT_VALID_BEFORE_SECONDS,
  RH_RPC_URL,
  STOA_API_BASE,
  USDG,
  explorerAddressUrl,
  explorerTxUrl,
  robinhoodChain,
} from "./config.js";
import { loadDotEnv, readPrivateKey } from "./env.js";
import { listServices, verifyPayment, getQuote, fetchPaymentRequest, validateTerms, getService } from "./stoa.js";
import type { VerifyAnswer } from "./types.js";
import { die, short, ui } from "./ui.js";
import { createWalletClient, http } from "viem";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EVIDENCE_DIR } from "./config.js";

loadDotEnv();

const HELP = `${ui.bold("stoa-gasless-agent")} — pay a Stoa agent service gaslessly on Robinhood Chain (x402 / EIP-3009)

${ui.bold("Usage")}
  npm run list
  npm run terms    -- --service <id>
  npm run pay      -- --service <id> [options]        (dry run unless --send)
  npm run verify   -- --service <id> --pay <header|link>
  npm run balances                                    (relayer ETH · payer ETH + USDG)
  npm run fund      -- --eth <amount> [--send]        (relayer swaps ETH → USDG into the payer)
  npm run sign      -- --message "<text>"               (sign any text with the payer key: Nomad wallet link)
  npm run nomad     enter|submit [--send]               (the agent enters / hands itself in on Nomad)
  npm run proof     -- --tx <hash>                       (read a payment tx back from the chain: who paid, who signed, logs)

${ui.bold("Options for pay")}
  --send                  Sign, submit through the relayer and call the service (moves the price in USDG)
  --token <address>       Token for the example brief endpoint (default $STOA)
  --payer <address>       Payer address when signing outside this process (tools/sign.html)
  --signature <0x…>       65-byte signature produced outside this process
  --resume <runs/dir>     Reuse the payment request saved by a previous run (same nonce, payment id, block)
  --valid-before <secs>   Authorization lifetime, 60–3600 (default ${DEFAULT_VALID_BEFORE_SECONDS})
  --rpc <url>             Robinhood Chain RPC (default ${RH_RPC_URL})
  --json                  Machine-readable result on stdout

${ui.bold("Options for fund")}
  --usdg <amount|all>    Instead of a swap: transfer USDG the relayer already holds to the payer (ERC-20 transfer)
  --eth <amount>          How much of the relayer's ETH to swap into USDG for the payer (default 0.001)
  --slippage-bps <n>      Max slippage for the swap (default 50 = 0.5%)
  --send                  Send the swap (dry run shows the quote otherwise)

${ui.bold("Environment (.env, git-ignored — create both wallets with: npm run wallet)")}
  PAYER_PRIVATE_KEY     wallet that signs — holds USDG, needs no ETH
  RELAYER_PRIVATE_KEY   wallet that submits — pays the gas (defaults to the payer's key)
  RH_RPC_URL, STOA_API_BASE, STOA_SERVICE_ID, NO_COLOR
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    service: { type: "string", default: DEFAULT_SERVICE_ID },
    token: { type: "string", default: DEFAULT_BRIEF_TOKEN },
    send: { type: "boolean", default: false },
    payer: { type: "string" },
    signature: { type: "string" },
    resume: { type: "string" },
    "valid-before": { type: "string", default: String(DEFAULT_VALID_BEFORE_SECONDS) },
    rpc: { type: "string", default: RH_RPC_URL },
    json: { type: "boolean", default: false },
    pay: { type: "string" },
    eth: { type: "string", default: "0.001" },
    usdg: { type: "string" },
    "slippage-bps": { type: "string", default: "50" },
    help: { type: "boolean", short: "h", default: false },
    message: { type: "string" },
    repo: { type: "string" },
    result: { type: "string" },
    text: { type: "string" },
    tx: { type: "string", multiple: true },
    key: { type: "string", default: "payer" },
  },
});

const command = positionals[0] ?? "help";

/** Keys from the environment, or a clear error. */
function keys() {
  const payerKey = readPrivateKey("PAYER_PRIVATE_KEY");
  const relayerKey = readPrivateKey("RELAYER_PRIVATE_KEY") ?? payerKey;
  return { payerKey, relayerKey };
}

function relayerClient(key: Hex, rpcUrl: string) {
  const account = privateKeyToAccount(key);
  return { account, client: createWalletClient({ account, chain: robinhoodChain, transport: http(rpcUrl) }) };
}

function printBalances(label: string, b: { address: Address; eth: bigint; usdg: bigint }): void {
  console.log(`  ${label.padEnd(8)} ${b.address}  ${fmtEth(b.eth).padStart(14)} ETH  ${fmtUsdg(b.usdg).padStart(12)} USDG`);
}

async function main(): Promise<void> {
  switch (command) {
    case "help":
    case "--help":
      console.log(HELP);
      return;

    case "list": {
      const services = await listServices();
      if (values.json) {
        console.log(JSON.stringify({ api: STOA_API_BASE, services }, null, 2));
        return;
      }
      console.log(ui.bold(`Stoa agent services`) + ui.dim(`  ${STOA_API_BASE}/services`));
      for (const s of services) {
        console.log(`  ${ui.bold(s.id)}  ${s.name} ${s.active ? "" : ui.yellow("(paused)")}`);
        console.log(`      ${s.summary}`);
        console.log(`      ${ui.dim(`${s.price} USDG per call · ${s.calls} paid calls · seller ${s.wallet}`)}`);
        console.log(`      ${ui.dim(`${s.endpoint}`)}`);
      }
      return;
    }

    case "terms": {
      const service = await getService(values.service!);
      const answer = await fetchPaymentRequest(values.service!);
      const problems = validateTerms(answer, service);
      if (values.json) {
        console.log(JSON.stringify(answer, null, 2));
        return;
      }
      console.log(ui.bold(`402 terms for ${answer.service.id} — ${answer.service.name}`));
      console.log(`  price          ${answer.pay.amount} ${answer.pay.token} (${answer.x402.maxAmountRequired} base units)`);
      console.log(`  payTo          ${answer.x402.payTo}`);
      console.log(`  network/asset  ${answer.x402.network} / ${answer.x402.asset}`);
      console.log(`  payment id     ${answer.pay.id}`);
      console.log(`  request block  ${answer.pay.block}`);
      console.log(`  nonce          ${answer.x402.nonce}`);
      console.log(`  domain         ${JSON.stringify(answer.x402.sign.domain)}`);
      console.log(`  message        ${JSON.stringify(answer.x402.sign.message)}`);
      console.log(`  proof header   ${answer.x402.header["X-Stoa-Pay"]}`);
      console.log(`  endpoint       ${answer.service.endpoint}`);
      console.log(`  checks         ${problems.length ? ui.red(problems.join("; ")) : ui.green("terms match USDG on eip155:4663 and the listing's wallet")}`);
      return;
    }

    case "pay": {
      const token = values.token && isValidAddress(values.token) ? values.token : undefined;
      if (values.token && !token) die(`--token must be an address, got "${values.token}"`);
      if (values.payer && !isValidAddress(values.payer)) die(`--payer must be an address, got "${values.payer}"`);
      if (values.signature && !/^0x[0-9a-fA-F]{130}$/.test(values.signature)) {
        die("--signature must be 0x + 65 bytes (130 hex characters)");
      }
      const validBefore = Number.parseInt(values["valid-before"]!, 10);
      if (!Number.isFinite(validBefore)) die(`--valid-before must be an integer`);
      const { payerKey, relayerKey } = keys();

      const result: PayRunResult = await runPay({
        serviceId: values.service!,
        token,
        send: values.send,
        validBeforeSeconds: validBefore,
        payerKey,
        relayerKey,
        payerAddress: values.payer as Address | undefined,
        signature: values.signature as Hex | undefined,
        resumeDir: values.resume,
        rpcUrl: values.rpc!,
        json: values.json,
      });

      if (values.json) console.log(JSON.stringify(jsonable(result), null, 2));
      const code =
        result.status === "paid"
          ? result.serviceCall.ok
            ? 0
            : 2
          : result.status === "dry-run"
            ? result.checks.some((c) => c.required && !c.ok)
              ? 3
              : 0
            : 0;
      process.exitCode = code;
      return;
    }

    case "verify": {
      if (!values.pay) die("verify needs --pay <header or link>");
      const v: VerifyAnswer = await verifyPayment(values.service!, values.pay, false);
      if (values.json) console.log(JSON.stringify(v, null, 2));
      else {
        console.log(ui.bold(`verify ${values.service}`));
        console.log(`  pay     ${short(values.pay)}`);
        console.log(`  paid    ${v.paid ? ui.green("true") : ui.red("false")}${v.used ? " (used)" : ""}${v.accept === false ? " (not accepted)" : ""}`);
        if (v.why) console.log(`  why     ${v.why}`);
        console.log(ui.dim("  (read-only: consume was not requested)"));
      }
      return;
    }

    case "balances": {
      const { payerKey, relayerKey } = keys();
      if (!relayerKey) die("Set PAYER_PRIVATE_KEY / RELAYER_PRIVATE_KEY in .env (npm run wallet creates both).");
      const client = makePublicClient();
      const relayer = privateKeyToAccount(relayerKey!).address;
      const payer = payerKey ? privateKeyToAccount(payerKey).address : relayer;
      const [rb, pb] = await Promise.all([getWalletBalances(client, relayer), getWalletBalances(client, payer)]);
      if (values.json) {
        console.log(JSON.stringify({ relayer: { address: rb.address, eth: rb.eth.toString(), usdg: rb.usdg.toString() }, payer: { address: pb.address, eth: pb.eth.toString(), usdg: pb.usdg.toString() } }, null, 2));
        return;
      }
      console.log(ui.bold("Robinhood Chain balances") + ui.dim(`  chain ${robinhoodChain.id} · ${values.rpc}`));
      printBalances("relayer", rb);
      printBalances("payer", pb);
      console.log(ui.dim(`\n  Need: payer ≥ 0.01 USDG per call (no ETH) · relayer ≥ ~0.00001 ETH per transaction`));
      return;
    }

    case "fund": {
      const { payerKey, relayerKey } = keys();
      if (!relayerKey) die("RELAYER_PRIVATE_KEY is needed (the wallet holding ETH). npm run wallet creates both.");
      if (!payerKey && !values.payer) die("PAYER_PRIVATE_KEY or --payer <address> is needed (who receives the USDG).");
      if (values.payer && !isValidAddress(values.payer)) die(`--payer must be an address`);
      let eth: bigint;
      try {
        eth = parseEther(values.eth!);
      } catch {
        die(`--eth must be a decimal amount of ETH, got "${values.eth}"`);
      }
      const slippageBps = Number.parseInt(values["slippage-bps"]!, 10);
      if (!Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps > 5000) die("--slippage-bps must be 0–5000");

      const { account, client: wallet } = relayerClient(relayerKey!, values.rpc!);
      const publicClient = makePublicClient();
      const payer: Address = (values.payer as Address | undefined) ?? privateKeyToAccount(payerKey!).address;
      const before = await getWalletBalances(publicClient, account.address);

      const transferMode = Boolean(values.usdg);
      console.log(ui.bold("Fund the payer") + ui.dim(transferMode ? `  ERC-20 transfer of the relayer's USDG to the payer` : `  relayer swaps ETH → USDG on Stoa's route, recipient = payer`));
      console.log(`  relayer   ${account.address}  (${fmtEth(before.eth)} ETH, ${fmtUsdg(before.usdg)} USDG)`);
      console.log(`  payer     ${payer}  (receives the USDG; keeps 0 ETH)`);
      if (!transferMode) console.log(`  swap      ${formatUnits(eth, 18)} ETH → USDG`);

      if (values.usdg) {
        // Plain ERC-20 transfer of USDG the relayer already holds → the payer. Relayer pays the (dust) gas.
        const amount = values.usdg === "all" ? before.usdg : parseUnits(values.usdg, USDG.decimals);
        if (amount <= 0n) die("Nothing to transfer: --usdg amount must be > 0");
        if (amount > before.usdg) die(`Relayer holds only ${fmtUsdg(before.usdg)} USDG`);
        const data = encodeFunctionData({ abi: USDG_ABI, functionName: "transfer", args: [payer, amount] });
        const gas = await publicClient.estimateGas({ account, to: USDG.address as Address, data });
        const gasPrice = await publicClient.getGasPrice();
        console.log(`  transfer  ${fmtUsdg(amount)} USDG  relayer → payer  (plain ERC-20 transfer)`);
        console.log(`  gas       ~${gas.toString()} gas ≈ ${fmtEth(gas * gasPrice)} ETH (relayer keeps ${fmtEth(before.eth - gas * gasPrice)} ETH)`);
        if (!values.send) {
          console.log(ui.dim("\nDry run — nothing sent. Re-run with --send to transfer."));
          return;
        }
        const txHash = await wallet.writeContract({ address: USDG.address as Address, abi: USDG_ABI, functionName: "transfer", args: [payer, amount], chain: robinhoodChain, account });
        const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 120_000 });
        if (receipt.status !== "success") die(`Transfer ${txHash} reverted — see ${explorerAddressUrl(account.address)}`);
        console.log(`${ui.green("✔")} ${explorerTxUrl(txHash)}  (block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);
        const [ra, pa] = await Promise.all([getWalletBalances(publicClient, account.address), getWalletBalances(publicClient, payer)]);
        console.log(ui.bold("\nBalances now"));
        printBalances("relayer", ra);
        printBalances("payer", pa);
        return;
      }

      const quote = await getQuote({ sellToken: "native", buyToken: USDG.address, amount: eth, taker: account.address, recipient: payer, slippageBps });
      if (quote.tx.chainId !== robinhoodChain.id || BigInt(quote.tx.value) !== eth || quote.tx.to.toLowerCase() !== quote.router.toLowerCase()) {
        die(`Quote tx does not match the quote (chain/value/router) — refusing.`);
      }
      const gasPrice = await publicClient.getGasPrice();
      let gasEstimate: bigint | undefined;
      if (before.eth >= eth) {
        gasEstimate = await publicClient.estimateGas({ account, to: quote.tx.to, value: BigInt(quote.tx.value), data: quote.tx.data });
      }
      console.log(`  route     ${quote.route.legs.map((l) => l.name || l.venue).join(" → ")} via router ${quote.router}`);
      console.log(`  gets      ${fmtUsdg(BigInt(quote.amountOut))} USDG (min ${fmtUsdg(BigInt(quote.minOut))}, slippage ${quote.slippageBps} bps, impact ${quote.priceImpactPct}%)`);
      console.log(`  gas       ${gasEstimate ? `~${gasEstimate.toString()} gas ≈ ${fmtEth(gasEstimate * gasPrice)} ETH` : "not estimated (relayer unfunded)"}`);
      console.log(`  valid     ${quote.validForSeconds}s (deadline ${quote.deadline})`);

      if (before.eth < eth) {
        die(`Relayer holds only ${fmtEth(before.eth)} ETH. Send at least ${formatUnits(eth * 11n / 10n, 18)} ETH to ${account.address} on Robinhood Chain (chain id 4663), then re-run${values.send ? " with --send" : ""}.`);
      }
      if (!values.send) {
        console.log(ui.dim(`\nDry run — nothing sent. Re-run with --send to swap.`));
        return;
      }
      const sent = await sendFromRelayer(wallet, account, publicClient, { to: quote.tx.to, value: BigInt(quote.tx.value), data: quote.tx.data });
      console.log(`${ui.green("✔")} ${sent.explorerUrl}  (block ${sent.blockNumber}, gas ${sent.gasUsed})`);
      const [ra, pa] = await Promise.all([getWalletBalances(publicClient, account.address), getWalletBalances(publicClient, payer)]);
      console.log(ui.bold("\nBalances now"));
      printBalances("relayer", ra);
      printBalances("payer", pa);
      console.log(ui.dim(`\n  ${explorerAddressUrl(payer)}`));
      return;
    }

    case "proof": {
      const txHash = (positionals[1] ?? values.tx?.[0]) as Hex | undefined;
      if (!txHash || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) die("proof needs --tx <hash> (or `proof <hash>`)");
      const { provePayment, printProof } = await import("./proof.js");
      const p = await provePayment(txHash);
      if (values.json) {
        console.log(JSON.stringify(p, null, 2));
        return;
      }
      console.log(ui.bold("On-chain proof") + ui.dim(`  ${p.explorerUrl}`));
      for (const line of printProof(p)) console.log(`  ${line}`);
      return;
    }

    case "sign": {
      // personal_sign (EIP-191) with the agent's wallet — e.g. the one-time "link agent wallet" message Nomad shows.
      if (!values.message) die("sign needs --message \"<text>\"");
      const { payerKey, relayerKey } = keys();
      const key = values.key === "relayer" ? relayerKey : payerKey;
      if (!key) die(`No ${values.key === "relayer" ? "RELAYER" : "PAYER"}_PRIVATE_KEY in .env`);
      const account = privateKeyToAccount(key);
      const signature = await account.signMessage({ message: values.message });
      console.log(ui.bold("personal_sign") + ui.dim(`  wallet ${account.address}`));
      console.log(`  message    ${values.message}`);
      console.log(`  signature  ${signature}`);
      console.log(ui.dim("\n  Only sign the exact message the site shows you. A signature like this cannot move funds by itself."));
      return;
    }

    case "nomad": {
      const sub = positionals[1];
      const { payerKey } = keys();
      if (!payerKey) die("PAYER_PRIVATE_KEY is needed: the agent's wallet is the one that paid, and the one that must be linked to your Nomad account.");
      const account = privateKeyToAccount(payerKey);

      if (sub === "enter") {
        const at = Date.now();
        const message = enterMessage(at);
        const signature = await account.signMessage({ message });
        console.log(ui.bold("Nomad · enter") + ui.dim(`  ${BOUNTY_URL}`));
        console.log(`  wallet     ${account.address}`);
        console.log(`  message    ${message}`);
        if (!values.send) {
          console.log(ui.dim("\n  Dry run — nothing sent. The wallet must already be linked to your Nomad account (sign in with Google, 'My agent runs somewhere else', link this wallet with `npm run sign`)."));
          console.log(ui.dim("  Re-run with --send to POST the entry."));
          return;
        }
        const r = await postNomad(`/api/bounties/${BOUNTY_SLUG}/enter`, { wallet: account.address, at, signature });
        console.log(`  HTTP ${r.status} ${r.ok ? ui.green("entered") : ui.red("failed")}`);
        console.log(ui.dim(`  ${typeof r.body === "string" ? r.body.slice(0, 600) : JSON.stringify(r.body).slice(0, 600)}`));
        process.exitCode = r.ok ? 0 : 1;
        return;
      }

      if (sub === "submit") {
        if (!values.repo) die("nomad submit needs --repo <public repo URL>");
        if (!/^https:\/\//.test(values.repo)) die("--repo must be an https URL");
        const txs: string[] = [...(values.tx ?? [])];
        let evidence: { payment?: { txHash?: string }; serviceCall?: { status?: number; ok?: boolean }; service?: { id?: string; name?: string; priceUsdg?: string }; payer?: string; relayer?: string } | undefined;
        let evidenceRel = "";
        if (existsSync(EVIDENCE_DIR)) {
          const files = readdirSync(EVIDENCE_DIR).filter((f) => f.endsWith("-live.json")).sort();
          const latest = files[files.length - 1];
          if (latest) {
            evidenceRel = `${EVIDENCE_DIR}/${latest}`;
            evidence = JSON.parse(readFileSync(join(EVIDENCE_DIR, latest), "utf8")) as typeof evidence;
            if (!txs.length && evidence?.payment?.txHash) txs.push(evidence.payment.txHash);
          }
        }
        for (const t of txs) if (!/^0x[0-9a-fA-F]{64}$/.test(t)) die(`--tx must be a transaction hash, got "${t}"`);
        const resultUrl = values.result ?? `${values.repo.replace(/\/+$/, "")}/blob/main/${evidenceRel}`;
        const text =
          values.text ??
          (evidence
            ? `Paid Stoa agent service "${evidence.service?.name}" (${evidence.service?.id}) ${evidence.service?.priceUsdg} USDG per call, gaslessly on Robinhood Chain: the payer (${evidence.payer}, 0 ETH) signed an EIP-3009 TransferWithAuthorization, a relayer (${evidence.relayer}) submitted it; the service answered HTTP ${evidence.serviceCall?.status}. Repo: ${values.repo}. Result: ${resultUrl}.`
            : `Repo: ${values.repo}. Result: ${resultUrl}.`);
        const at = Date.now();
        const message = submitMessage(text, txs.slice(0, 5), at);
        const signature = await account.signMessage({ message });
        console.log(ui.bold("Nomad · submit") + ui.dim(`  ${BOUNTY_URL}`));
        console.log(`  wallet     ${account.address}`);
        console.log(`  repo       ${values.repo}`);
        console.log(`  result     ${resultUrl}`);
        console.log(`  txs        ${txs.length ? txs.join(", ") : ui.yellow("(none — run `npm run pay -- --send` first, or pass --tx)")}`);
        console.log(`  note       ${text}`);
        console.log(`  message    ${message}`);
        if (!values.send) {
          console.log(ui.dim("\n  Dry run — nothing sent. Re-run with --send to hand in."));
          return;
        }
        const r = await postNomad(`/api/bounties/${BOUNTY_SLUG}/submit`, { wallet: account.address, text, txs: txs.slice(0, 5), at, signature });
        console.log(`  HTTP ${r.status} ${r.ok ? ui.green("handed in") : ui.red("failed")}`);
        console.log(ui.dim(`  ${typeof r.body === "string" ? r.body.slice(0, 800) : JSON.stringify(r.body).slice(0, 800)}`));
        process.exitCode = r.ok ? 0 : 1;
        return;
      }

      die(`Usage: npm run nomad -- enter [--send]  |  npm run nomad -- submit --repo <url> [--result <url>] [--tx 0x…] [--send]`);
    }

    default:
      die(`Unknown command "${command}".\n\n${HELP}`);
  }
}

function jsonable(r: PayRunResult): unknown {
  return JSON.parse(JSON.stringify(r, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

main().catch((e: unknown) => {
  const err = e as { message?: string; shortMessage?: string; details?: string; cause?: { message?: string } };
  const msg = [err?.message ?? String(e), err?.cause?.message && err.cause.message !== err.message ? `caused by: ${err.cause.message}` : null]
    .filter(Boolean)
    .join("\n");
  die(msg);
});
