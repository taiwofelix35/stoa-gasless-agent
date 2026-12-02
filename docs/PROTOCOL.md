# Protocol notes — Stoa agent services, gasless (x402 / EIP-3009) path

Everything below was read from Stoa's public docs (<https://stoadex.com/docs/agent-services>)
and confirmed against the **live** API and **live** Robinhood Chain mainnet RPC on 2026-12-01.
Nothing here required funds: all probes were `GET`s and `eth_call`s.

## 1. Endpoints

| step | call | notes |
|---|---|---|
| find | `GET https://stoadex.com/api/v1/services` | directory; each listing has `id, name, endpoint, price, wallet` (seller) and `active` |
| 402 terms | `GET https://stoadex.com/api/v1/services/<id>/call` | **fresh** payment request: `pay.{id,block}`, `x402.{payTo,maxAmountRequired,nonce,sign,header,…}`. Nothing is stored; nonce/payment id/block are per request. |
| pay | `USDG.transferWithAuthorization(from,to,value,validAfter,validBefore,nonce,v,r,s)` on chain **4663** | anyone submits (relayer pays gas) |
| call | `GET <endpoint>` with header `X-Stoa-Pay: stoa3009:<service id>:<payment id>:<block>:<payer>` | the template is `x402.header["X-Stoa-Pay"]` with `<payer address>` replaced |
| (seller) verify | `GET https://stoadex.com/api/v1/services/verify?service=<id>&pay=<header>&consume=1` | `paid: true` only if Stoa finds `AuthorizationUsed(payer, nonce)` **and** a USDG transfer ≥ price to the seller's wallet in that tx; `consume=1` marks it used once |

The example listing `ed1bd215` ("Stoa trade brief (example)") costs **0.01 USDG** (`maxAmountRequired = "10000"`, 6 decimals), endpoint `https://stoadex.com/api/v1/services/example/brief?token=<Robinhood Chain token>`. Without a paid header it answers HTTP 402 with a standard x402 `accepts` entry.

## 2. The `x402` block (abridged, live)

```json
{
  "x402Version": 1, "scheme": "exact", "network": "eip155:4663",
  "asset": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  "payTo": "<seller wallet>",
  "maxAmountRequired": "10000",
  "resource": "https://stoadex.com/api/v1/services/example/brief",
  "maxTimeoutSeconds": 3600,
  "extra": { "name": "Global Dollar", "version": "1" },
  "nonce": "0x<32 bytes, issued per request>",
  "sign": {
    "domain": { "name": "Global Dollar", "version": "1", "chainId": 4663, "verifyingContract": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" },
    "primaryType": "TransferWithAuthorization",
    "message": { "from": "<payer>", "to": "<seller>", "value": "10000", "validAfter": "0", "validBefore": "<unix time, at most 1 hour ahead>", "nonce": "0x<same nonce>" }
  },
  "header": { "X-Stoa-Pay": "stoa3009:ed1bd215:<payment id>:<block>:<payer address>" }
}
```

The agent signs exactly this: `value = maxAmountRequired`, `validAfter = 0`, `validBefore = now + ≤ 3600 s`
(default 1800 s), `nonce` = Stoa's. Types:

```
TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)
```

USDG has no `version()` getter; the domain version `"1"` is confirmed by reproducing the
contract's `DOMAIN_SEPARATOR()` (`0x7a3d7400…d5b62036` on 4663)
from `{name, version, chainId, verifyingContract}`. `src/chain.ts` re-checks this on every run.

## 3. Free on-chain validation of a signature (`eth_call`)

`eth_call` of the exact `transferWithAuthorization` calldata with a **valid** signature from an
**unfunded** address reverts with `InsufficientFunds()` — i.e. USDG validated the signature and
only the balance was short. A corrupted `r`/`s`/`v` reverts with `InvalidSignature()`; an expired
`validBefore` with `AuthorizationExpired()`. Custom-error selectors observed on 4663:

| selector | error | meaning for the agent |
|---|---|---|
| `0x356680b7` | `InsufficientFunds()` | signature valid; payer short on USDG |
| `0x8baa579f` | `InvalidSignature()` | encoding/key/domain mismatch — hard stop |
| `0x0f05f5bf` | `AuthorizationExpired()` | `validBefore` passed — hard stop, new request |
| `0x18b980b2` | `AuthorizationUsed()` | nonce already consumed — hard stop |
| (no revert) | — | would succeed — safe to submit |

`simulateAuthorization()` in `src/chain.ts` does this via raw JSON-RPC (viem's higher-level
`simulateCalls` reported only "returned no data" against this RPC; the raw call returns the selector).

## 4. How this differs from stock x402

- No facilitator: **you** (or your relayer) submit the authorization. Stoa never submits or holds funds.
- No `X-PAYMENT` base64 header: the proof is `X-Stoa-Pay: stoa3009:<service>:<payment id>:<block>:<payer>`.
- The nonce is **issued by Stoa** per payment request (derived from service + payment), not generated client-side.
- `maxTimeoutSeconds = 3600`: authorizations are valid ≤ 1 h.
- A payment request also carries a plain **Stoa Pay link** (`pay.link`, `then.header.X-Stoa-Pay`) for wallets that prefer a normal transfer; the same `verify` accepts both kinds.

## 5. Seller-side check (for reference)

```js
const pay = req.headers["x-stoa-pay"];
const u = new URL("https://stoadex.com/api/v1/services/verify");
u.search = new URLSearchParams({ service: SERVICE_ID, pay, consume: "1" });
const v = await (await fetch(u)).json();
if (!v.paid)   return 402 { error: "payment not found", why: v.why };
if (!v.accept) return 409 { error: "this payment was already used" };
```

The agent's `callWithRetries()` treats `402 … "not paid yet"` right after the relayer's tx as
"not indexed yet" and retries for ~30 s; any other answer is final. One payment buys one call,
so a failed call after consumption needs a new payment.

## 6. References

- Stoa docs: <https://stoadex.com/docs/agent-services> · Stoa Pay: <https://stoadex.com/docs/stoa-pay>
- Stoa MCP server (`agent_services`, `buy_agent_service`, `pay_payment_link`): <https://stoadex.com/mcp>
- x402 spec / EVM exact scheme (USDG on `eip155:4663`): x402-foundation/x402 PR #4207
- EIP-3009 `transferWithAuthorization`: <https://eips.ethereum.org/EIPS/eip-3009>
- Robinhood Chain: chain 4663, RPC `https://rpc.mainnet.chain.robinhood.com`, explorer `https://robinhoodchain.blockscout.com`
