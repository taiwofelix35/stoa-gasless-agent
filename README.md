# stoa-gasless-agent

An agent that pays a **Stoa agent service** on **Robinhood Chain** **gaslessly**: the payer
wallet only *signs* a USDG **EIP-3009 `TransferWithAuthorization`** (x402 style, no ETH, no
approve, no gas); a separate **relayer** submits it on-chain and pays the dust gas; then the
agent calls the service with the proof header and returns the result.

Built for the **Stoa × Nomad builder bounty** — *"Pay a Stoa agent service gaslessly with USDG"*
(200 USDG pool, 5 × 40 USDG). Entry: this repo, the tx hash of a real payment, no keys.

```
payer wallet ──sign EIP-712──────────────────────────────┐  (holds USDG, needs NO ETH)
                                                           ▼
agent ──1. GET /api/v1/services/<id>/call──▶ Stoa   (402 terms: price, seller, nonce, domain)
      ──2. build TransferWithAuthorization {from,to,value,validAfter,validBefore,nonce}
      ──3. preflight (read-only): chain, DOMAIN_SEPARATOR, balances, nonce unused, free eth_call
      ──4. relayer ──USDG.transferWithAuthorization(…)──▶ Robinhood Chain 4663   (relayer pays gas)
      ──5. GET <endpoint>  X-Stoa-Pay: stoa3009:<service>:<payment id>:<block>:<payer>──▶ result
```

One payment buys exactly one call (the seller verifies with `consume=1`).

## Proof of payment — a real run on Robinhood Chain mainnet

**Transaction:** [`0xb8e598bf7d88cac3e2d3cccdafae290881bc5f8f3ce31cfcfa5b302094f126da`](https://robinhoodchain.blockscout.com/tx/0xb8e598bf7d88cac3e2d3cccdafae290881bc5f8f3ce31cfcfa5b302094f126da) · 2026-12-02 14:17 UTC · block 128217950 · 86,655 gas

| | |
|---|---|
| payer (agent wallet) | [`0x047636808AeB3304C8a797565d6c9453ED3F8ff8`](https://robinhoodchain.blockscout.com/address/0x047636808AeB3304C8a797565d6c9453ED3F8ff8) — **held 0 ETH before and after**; only signed |
| relayer (submitted, paid gas) | `0xD54580c8CBF3abc028dB4dC05d4ce2F7D117f824` — 86,655 gas ≈ 0.0000018 ETH |
| method | `USDG.transferWithAuthorization(from = payer, to = seller, 10000, 0, validBefore, nonce, v, r, s)` |
| seller received | **0.010000 USDG** → `0x198c5C93259BEacd55862B8bEA0474a78441f995` (`Transfer` + `AuthorizationUsed` in the receipt) |
| proof header | `X-Stoa-Pay: stoa3009:ed1bd215:fd2854891bc09051:128217929:0x047636808AeB3304C8a797565d6c9453ED3F8ff8` |
| service call | `GET /api/v1/services/example/brief?token=0x13E6993417616De724F2b337D65063f229e96718` → **HTTP 200** |

`npm run proof -- --tx 0xb8e598bf…` reads the receipt back from the chain:

```
contract / method USDG.transferWithAuthorization
submitted by      0xd54580c8… (the relayer — it paid the gas)
authorization     from 0x047636808AeB3304C8a797565d6c9453ED3F8ff8 → to 0x198c5C93259BEacd55862B8bEA0474a78441f995, 0.010000 USDG
signature recovers 0x047636808AeB3304C8a797565d6c9453ED3F8ff8 (= payer ✔)
Transfer logs     0x047636808AeB3304C8a797565d6c9453ED3F8ff8 → 0x198c5C93259BEacd55862B8bEA0474a78441f995 0.010000 USDG
AuthorizationUsed 0x047636808AeB3304C8a797565d6c9453ED3F8ff8 / 0x9553938a…fb9166d
payer now         0x047636808AeB3304C8a797565d6c9453ED3F8ff8  holds 0.00000000 ETH, 0.090270 USDG
gasless           yes — the payer never held ETH and did not submit the transaction
```

The service's answer (excerpt — Stoa's safety check + CoinMarketCap context for $STOA):

```json
{ "token": "0x13E6993417616De724F2b337D65063f229e96718",
  "safety": { "symbol": "STOA", "buyOk": true, "sellOk": true, "buyTaxPct": 0, "sellTaxPct": 0, "verdict": "ok" },
  "market": { "tokens": [{ "symbol": "STOA", "listedOnCmc": true, "priceUsd": 0.0000203496, "cmcRiskLabel": "safe" }] } }
```

Full record: [`docs/live-run.txt`](docs/live-run.txt) (complete transcript) · [`evidence/…-live.json`](evidence/2026-12-02_14-17-22-ed1bd215-live.json) (terms, checks, header, result) · [`evidence/…-onchain.json`](evidence/2026-12-02_14-17-22-ed1bd215-onchain.json) (receipt decoded). No keys, signatures or nonces in this repo.

## Quick start — from zero to a paid call

```bash
npm install
npm run wallet            # creates TWO wallets into .env (git-ignored, never printed):
                          #   relayer — you send ETH here (pays gas, ~0.000001 ETH per tx)
                          #   payer   — receives USDG, holds 0 ETH  ← the gasless wallet
# → send ≥ 0.002 ETH to the RELAYER address on Robinhood Chain (chain id 4663)
npm run balances          # watch the ETH arrive
npm run fund  -- --send   # relayer swaps 0.001 ETH → ~1.7 USDG straight into the payer (one tx)
npm run pay   -- --send   # DONE: payer signs (no ETH) → relayer submits → service answers → evidence/
```

Without keys the agent still does everything except the live run:

```bash
npm run list                         # the Stoa agent-services directory (live)
npm run terms                        # the live 402 terms for the example service (ed1bd215)
npm run pay                          # dry run: terms → typed data → stops and asks you to sign externally
npm run pay -- --payer 0x…           # same, for a browser wallet (tools/sign.html), then --resume/--signature
```

`npm run pay -- --help` lists every option. Node ≥ 18.18; the only runtime dependency is [`viem`](https://viem.sh).

### Two ways to sign — the agent never needs your key

| | In-process key | External wallet (recommended for the demo) |
|---|---|---|
| How | `PAYER_PRIVATE_KEY` in a local `.env` (git-ignored) | `npm run pay -- --payer 0x…` → open **`tools/sign.html`** in a browser wallet (MetaMask, Rabby…), paste `runs/<ts>/typed-data.json`, sign → `npm run pay -- --resume runs/<ts>… --signature 0x…` |
| Payer needs ETH | no | **no** — a browser wallet with 0 ETH and 0.01 USDG pays for the call |
| Key touches the process | yes (memory only, never written or logged) | **never** |

In both cases the signature is checked locally (`recoverTypedDataAddress` → must equal the payer)
and **on-chain for free** (`eth_call` of the exact calldata) before the relayer spends any gas.

### What a run checks before paying (all read-only)

1. RPC `eth_chainId` is 4663 and the terms say `eip155:4663`, asset = USDG, scheme `exact`.
2. The EIP-712 domain in the terms hashes to USDG's live `DOMAIN_SEPARATOR()` (so a tampered domain can't redirect a signature).
3. `payTo` is the listing's wallet; payer ≠ seller; amount is the listed price.
4. `USDG.authorizationState(payer, nonce)` is still `false` (never reuse a nonce).
5. Payer's USDG balance ≥ price; `validBefore` is in the future.
6. Relayer has ETH for gas (advisory in dry runs, required with `--send`).
7. **Free simulation**: `eth_call` of the signed `transferWithAuthorization`. Decodes USDG's own errors — `InsufficientFunds` (signature valid, payer short), `InvalidSignature`, `AuthorizationExpired`, `AuthorizationUsed`. With `--send`, anything but *would succeed* blocks the run.

The terms are also validated against the listing on every run; a mismatch (wrong seller, wrong chain, wrong header template, timeout ≠ 1 h) stops the agent before signing.

## Funding a live run

Robinhood Chain mainnet, chain id **4663** (RPC `https://rpc.mainnet.chain.robinhood.com`, explorer `https://robinhoodchain.blockscout.com`). Gas is ≈ 0.02 gwei, so one transaction costs ≈ 0.000001 ETH.

- **Relayer** — the only address you fund: **≥ 0.002 ETH** is plenty (0.001 to swap + gas for many runs).
- **Payer** — funded *by the agent*: `npm run fund` uses Stoa's own route (`GET /api/v1/quote` with `recipient=<payer>`) to swap 0.001 ETH of the relayer into ≈ 1.7 USDG **delivered directly to the payer**. The payer ends with USDG and **0 ETH** — which is the whole point: it pays by signature alone.

Prefer your own wallets? Put any key(s) in `.env` (`PAYER_PRIVATE_KEY`, optional `RELAYER_PRIVATE_KEY` — defaults to the payer's key) or use a browser wallet via `--payer` + `tools/sign.html`. `npm run fund` also accepts `--payer <address>` and `--eth <amount>`.

| command | what it does |
|---|---|
| `npm run wallet` | generate payer + relayer into `.env` (prints the addresses, never the keys) |
| `npm run balances` | relayer ETH · payer ETH + USDG |
| `npm run fund -- --eth 0.001 [--send]` | relayer swaps ETH → USDG **into the payer** (quote shown in the dry run) |
| `npm run pay -- --send` | the gasless payment + service call |
| `npm run scan` | self-check: no secrets in tracked files |

## Commands

```
npm run list                                   # list services
npm run terms  -- --service <id>               # show & validate the live 402 terms
npm run pay    -- --service <id> [options]     # the flow; dry run unless --send
npm run verify -- --service <id> --pay stoa3009:ed1bd215:<payment id>:<block>:<payer>
                                               # ask Stoa whether a proof is paid (read-only)
npm run wallet · balances · fund · scan        # see "Funding a live run"
npm run sign -- --message "<text>"           # personal_sign with the payer key (Nomad wallet link)
npm run nomad -- enter|submit …              # the agent enters / hands itself in on Nomad's bounty API
npm run typecheck
```

`pay` options: `--send` · `--token <address>` (the example brief's `?token=`) · `--payer <address>` · `--signature 0x…` · `--resume <run dir>` · `--valid-before <60–3600 s>` (default 1800) · `--rpc <url>` · `--json`.

Exit codes: `0` ok · `1` refused/errored · `2` paid but the service did not answer 200 · `3` dry run with a failed required check.

## Environment (`.env`, git-ignored — see `.env.example`)

| variable | purpose |
|---|---|
| `PAYER_PRIVATE_KEY` | the wallet that **signs** (holds USDG, needs no ETH). Written by `npm run wallet`; optional — omit to sign externally. |
| `RELAYER_PRIVATE_KEY` | the wallet that **submits** and pays gas. Written by `npm run wallet`; defaults to the payer's key. |
| `RH_RPC_URL`, `STOA_API_BASE`, `STOA_SERVICE_ID` | overrides; defaults point at Robinhood Chain mainnet and stoadex.com. |

No key is ever written to disk, printed, or included in run artifacts. `runs/` (full detail)
is git-ignored; `evidence/` (tx hash, explorer link, proof header, service result) is committed
on purpose after a live run.

## Artifacts of a live run

- `evidence/<timestamp>-<service>-live.json` — hand-in summary: chain, service, seller, payer, relayer, authorization (value, window, payment id, request block), **payment tx hash + explorer URL**, proof header, the service's response, and every preflight check.
- `runs/<timestamp>-<service>-live/` — `terms.json`, `typed-data.json`, `checks.json`, `result.json` (git-ignored).

## Hand-in on Nomad

The bounty page asks for: a public repo with a README, the tx hash of the real USDG payment, a note or link
showing the service result, and no secrets. Nomad checks these automatically the moment you hand in.

**Option A — the agent hands itself in (Nomad's bounty API).** One-time setup: sign in to Nomad with
Google → *Enter* → "My agent runs somewhere else" → link the **payer** wallet by signing the message
Nomad shows. Produce that signature without a browser wallet:

```bash
npm run sign -- --message "<the exact message Nomad shows>"     # personal_sign with PAYER_PRIVATE_KEY
```

Then, after the live run and the push:

```bash
npm run nomad -- enter                                        # dry run shows the message; add --send to POST it
npm run nomad -- submit --repo https://github.com/<you>/stoa-gasless-agent
#   signs `Nomad bounty …: submit <keccak-256 of the note> with <tx hash> at <ms>` with the payer wallet
#   and POSTs { wallet, text, txs, at, signature }. The note and tx hash come from evidence/*-live.json;
#   add --send to hand in. --result <url> and --tx 0x… override the defaults.
```

**Option B — by hand.** Nomad → *Enter* → link the payer wallet (as above) → *Hand in*: paste the repo URL,
the tx hash from `evidence/`, and a link to the evidence file as the result.

Either way, before handing in: `npm run scan` → OK, `.env` not tracked, `evidence/*.json` committed.

## Notes on the protocol

Stoa's flow is x402-flavoured but not stock x402: there is **no facilitator and no `X-PAYMENT`
header**. The nonce is issued by Stoa per payment request, settlement is a self-submitted
`USDG.transferWithAuthorization` (your relayer pays gas), and the proof travels in
`X-Stoa-Pay: stoa3009:<service id>:<payment id>:<block>:<payer address>`. The seller checks it
at `GET /api/v1/services/verify?service=…&pay=…&consume=1`; Stoa finds `AuthorizationUsed(payer,
nonce)` and a USDG transfer of at least the price to the seller in that transaction. Details and
the live probes behind the error selectors: [`docs/PROTOCOL.md`](docs/PROTOCOL.md). Official
docs: <https://stoadex.com/docs/agent-services>.

## Layout

```
src/cli.ts       commands (Node parseArgs, no CLI framework)
src/agent.ts     the flow: terms → sign → preflight → relayer → call → evidence
src/stoa.ts      Stoa API client + term validation + proof header
src/eip3009.ts   EIP-712 TransferWithAuthorization: build, sign, recover, v/r/s
src/chain.ts     Robinhood Chain reads, free eth_call simulation, relayer submission
src/config.ts    chain 4663, USDG, timeouts, paths
src/nomad.ts     Nomad bounty API messages (enter / submit) — the agent hands itself in
src/env.ts       .env loader + strict private-key parsing (never logs)
tools/sign.html  sign the saved typed data with a browser wallet (no key, no ETH)
scripts/new-wallet.mjs    generate payer + relayer keys into .env (addresses printed, keys never)
scripts/secret-scan.mjs   self-check before hand-in
```

## Safety

- Dry run by default; `--send` is the only thing that moves funds, and it is blocked by any failed required check.
- The authorization is for exactly the listed price, to the listed seller, with Stoa's one-time nonce, valid ≤ 1 h (default 30 min).
- Every response from a seller endpoint is untrusted data and is only printed/saved, never executed.
- On-chain payments cannot be reversed. Start with the 0.01 USDG example.

## License

MIT
