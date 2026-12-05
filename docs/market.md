# Third-party services (the market)

Anyone can sell a paid HTTP endpoint through Invoka. A listed service gets its own ENS name,
`<label>.market.invoka.eth`, owned by the seller's wallet. Buyer agents find it on ENS and pay it
per call with x402, after the same checks as for Invoka's own services.

## How it works on ENS

| Name | Who controls it | What it holds |
| --- | --- | --- |
| `invoka.eth` | the owner | `xyz.invoka.market = market.invoka.eth` (agents find the market from the parent) |
| `market.invoka.eth` | the owner; own subname registry and own resolver | `xyz.invoka.services`: the roster of listed labels |
| `<label>.market.invoka.eth` | the seller's wallet; own resolver | price, payment token, payee address, endpoint, optional code hash and source |

The server's registrar wallet (`ENS_REGISTRAR_KEY`, the same hot wallet as for `agents.invoka.eth`)
can do exactly two things here: register a new name in `market.invoka.eth`'s registry, and set the
roster record on `market.invoka.eth`. It holds no role on `invoka.eth`'s registry or resolver, so it
cannot touch the first-party roster or records, and no role on a seller's resolver, so after listing
only the seller can change their price, payee or endpoint. The `market` dry run proves each of these
with simulated writes that must revert.

`market.invoka.eth` needs its own resolver because a Permissioned Resolver scopes a setter grant to
a record key, not to a name. On the parent's resolver, a grant for `xyz.invoka.services` would also
cover the first-party roster.

A listed name carries the same records as a first-party service (`description`, `url`,
`agent-context`, `agent-endpoint[web]`, `xyz.invoka.service`, `xyz.invoka.price`,
`xyz.invoka.payment`, the ETH and Base Sepolia `addr`, ENSIP-31 `payment-preference`), plus
`xyz.invoka.seller = third-party` and optional `xyz.invoka.code`, `xyz.invoka.source`,
`agent-endpoint[mcp]` and `agent-endpoint[a2a]`. In `xyz.invoka.service`, `input` is `"json"`.

## The seller's endpoint

- `POST`, `content-type: application/json`, body `{"input": <text or JSON object>}`.
- Unpaid: answer `402` with a `PAYMENT-REQUIRED` header (base64 JSON, x402 v2): scheme `exact`,
  network `eip155:84532`, asset USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, `payTo` the
  payee, `amount` the price in 6-decimal units.
- Paid (`PAYMENT-SIGNATURE`): verify and settle with an x402 facilitator, then answer `200` JSON
  with a `PAYMENT-RESPONSE` header. A string field `markdown` is shown as text in the app.

Listing calls the endpoint unpaid first. The 402 must ask for exactly the price and payee in the
form, or the listing is refused: the buyer agent makes the same comparison before every payment,
so a mismatch would list a service no agent will pay.

**Code hashes.** For first-party services the app compares the hash on ENS with the code that
runs. A seller's hash is only their claim, and the app labels it "self-declared". In the buyer
agent's four checks, the code check passes for a declared hash (or none), but if the service itself
reports a different hash from the one on its name, the agent refuses to pay.

## Example seller: ens-profile

`web/src/app/api/examples/ens-profile/route.ts` is a complete x402 seller in one file. It takes an
ENS name and returns its address and main profile records (mainnet, then Sepolia). It is deployed
with the web app at `/api/examples/ens-profile`, but it acts as an outside seller: it pays
`EXAMPLE_SELLER_PAYEE`, a different wallet from Invoka's services, and is listed like any other.

```bash
# Hosted: set EXAMPLE_SELLER_PAYEE (an address; no key needed) in Vercel, then
curl https://<deployment>/api/examples/ens-profile                 # free description and price
curl -i -X POST -H 'content-type: application/json' \
  -d '{"input":"vitalik.eth"}' https://<deployment>/api/examples/ens-profile   # 402 + PAYMENT-REQUIRED
```

Locally: `EXAMPLE_SELLER_PAYEE=0x… MARKET_ALLOW_LOCAL=1 SELLER_LISTING=1 pnpm dev`, then list
`http://localhost:3000/api/examples/ens-profile`. On Vercel, endpoints must be public https URLs.

## Setting it up (owner, once)

```bash
cd ens
pnpm market            # dry run: registry, resolver, market.<parent>, the parent's pointer, probes
pnpm market --send     # signed by PRIVATE_KEY (the owner); registrar address from ENS_REGISTRAR_KEY
```

## Listing, updating and delisting

- **Web:** `/market`. Sign in, fill in the form, **Check** (calls the endpoint and shows the records),
  then **List it**: the registrar sends up to three Sepolia transactions (the seller's resolver with
  the records, the name registered to the seller, the roster). Gated by `SELLER_LISTING=1`, at most
  `MARKET_MAX_PER_WALLET` listings per wallet, rate-limited per server instance.
- **Update:** on `/market`, **Edit** one of your listings. The server checks the new values and the
  402 again, then your wallet signs one `multicall` on your own resolver. The server cannot do it.
- **Delist:** the registrar removes the label from the roster. Optionally your wallet also clears the
  price and run URL on the name, so it is no longer a service even by name. The name stays yours.
- **CLI (registrar):**

```bash
cd ens
pnpm list-service ens-profile --owner 0xSELLER --endpoint https://<deployment>/api/examples/ens-profile \
  --price 0.05 --description "Look up an ENS name: its address and main profile records."   # dry run
pnpm list-service … --send
pnpm delist-service ens-profile [--send]
```

## Buying

- **App:** third-party services appear under "From other sellers" on `/app` and on `/market`, marked
  third-party with the seller's ENS name or address. "Pay & run" goes through `POST /api/market/run`:
  the run URL, price, payee, network and token come from ENS, the 402 must match them and the
  agent's cap, then the agent signs (Uniswap funding, the ENS purchase record and the Bloxchain
  top-up work as for first-party runs).
- **MCP / CLI:** `find_services` also lists the market's names; `call_service` (MCP) or
  `pnpm call <name> <input>` (CLI) calls one and pays with x402.

## Environment

| Variable | Where | Meaning |
| --- | --- | --- |
| `SELLER_LISTING` | web | `1` opens listing (discovery is always on once `market.<parent>` exists) |
| `ENS_REGISTRAR_KEY` | web, ens | registrar hot wallet (already used for user agents) |
| `MARKET_LABEL` | web, ens | namespace label, default `market` |
| `MARKET_MAX_PRICE`, `MARKET_MAX_PER_WALLET` | web | default `5.00` USDC and `3` |
| `MARKET_ALLOW_LOCAL` | web, local only | accept `http://localhost` endpoints |
| `EXAMPLE_SELLER_PAYEE`, `EXAMPLE_SELLER_PRICE` | web | the example seller's wallet and price (default `0.05`) |
| `X402_FACILITATOR_URL`, `MAINNET_RPC_URL` | web | optional, for the example seller |

## Limits

- Seller URLs are fetched only on public https hosts (checked after DNS), without redirects, with
  timeouts and a 1 MB cap. The DNS check and the fetch are separate lookups.
- The example seller claims payment nonces in memory per server instance. A reused authorization
  still cannot settle twice (EIP-3009 nonce), and nothing is returned before settlement.
- Rate limits are per server instance.
