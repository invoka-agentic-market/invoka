# Invoka: video script (ETHGlobal Agentic Markets)

**Pitch: agents that check what they buy before they pay.**

Target length: 3:30, within the 2–4 minute limit. Record at 1080p or higher and zoom the browser to 125% so the checklist reads on a phone. Values in [brackets] are filled in on recording day: take them from the live records, not from this file.

## Before recording

- Services are live under `invoka.eth`: `explain-tx.invoka.eth` and `gcms-profile.invoka.eth`, and the third-party seller's name once it is listed.
- Claude Code (or Claude Desktop) has the directory MCP: `claude mcp add invoka -- pnpm --dir <repo>/ens mcp`. Set `AGENT_PRIVATE_KEY` for the buyer agent (`concierge.invoka.eth`), funded with test USDC on Base Sepolia.
- In terminal 1: `cd web && node --env-file=.env --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/tamper-demo.mjs code --serve`. In terminal 2: `cd web && API_URL=http://localhost:8010 USE_LOCAL_API=1 pnpm dev`. Sign in on `localhost:3000/app` before recording.
- Have one recent Base Sepolia transaction hash ready for `explain-tx`.
- Open tabs: the hosted app, `/transparency`, Basescan for the x402 settlement, the ENS app for `invoka.eth`, and `/approvals`.

## Shot list

| # | Time | On screen | Narration |
| --- | --- | --- | --- |
| 1 | 0:00–0:20 | Black title card: "Agents are starting to pay agents." Then a plain HTTP 402 response, then a wallet signature popping through with no checks. | "Agents are starting to pay other agents for work: one HTTP 402, one signature, done. But what did the agent actually buy? Today it pays whatever the server asks, to whatever address it names, for whatever code happens to be running. Invoka fixes that: agents check what they buy before they pay." |
| 2 | 0:20–0:35 | ENS app: `invoka.eth` and its subnames. Zoom in on one service's records: `addr`, `xyz.invoka.price`, `xyz.invoka.payment`, `xyz.invoka.code`. | "Every service is an ENS name under invoka.eth. Its records say who gets paid, the price, the token and chain, where to call it, and a SHA-256 of the exact code it runs. That's the promise the seller makes on chain." |
| 3 | 0:35–1:05 | Claude Code, prompt: *"Explain this transaction for me, and don't spend more than 10 cents: 0x[tx]."* Show the tool calls: `find_services` (under invoka.eth) → `check_service explain-tx.invoka.eth` with four green ✓ → `run_service`, then the plain-English explanation. | "Here's Claude with Invoka's MCP server. I ask it to explain a transaction for under 10 cents. It finds explain-tx by its ENS name, with no URL given to it. Then it runs four checks: the name resolves, the running code matches the hash on ENS, the 402 terms match the records, and the price fits its cap. Only then does it pay [price] USDC with x402. No wallet pop-up, no gas." |
| 4 | 1:05–1:20 | Basescan: the x402 settlement. Then the agent's own ENS name `concierge.invoka.eth` with `xyz.invoka.last-purchase` updated. | "The payment settles on Base Sepolia, and the agent records the purchase on its own ENS name. Anyone can audit what it bought." |
| 5 | 1:20–1:35 | Web app `/app`: pick `gcms-profile.invoka.eth`, upload a GC-MS file, Run. The checklist turns green step by step, then the chromatogram and peak table appear. | "The same works for heavy work. This is a real lab analysis, GC-MS peak detection, called by its ENS name and paid by the same agent after the same four checks." |
| 6 | 1:35–2:10 | **The refusal.** Terminal 1 in a split screen: the diff `MIN_SIGNAL_TO_NOISE = 5.0 → 50.0  # tampered`. In the app (local, pointed at the tampered copy), press Run. The red **REFUSED TO PAY** panel appears: check 2 ✕, "ENS says dad291…" next to "Service says 8df43d…". Hold for 3 seconds. | "Now the seller quietly changes one line, so the service drops the small peaks and charges the same. Same name, same price, same endpoint. The agent asks the service for its code hash, compares it with ENS, and refuses to pay. It signs nothing. Here's the hash ENS promised, next to the hash the service is actually running." |
| 7 | 2:10–2:25 | Terminal: `tamper-demo.mjs payee`, then `price`. Show only the ✕ rows: "payee: ENS 0x3bcb… / service 0x…dEaD" and "price: ENS 0.50 / service 1.50". | "The same goes for a service that asks to be paid to another wallet, or tries to charge more than its name says. The same check runs in the web app, the CLI, MCP and A2A." |
| 8 | 2:25–2:50 | Seller onboarding: a second wallet lists its own service under `invoka.eth` ([seller name].invoka.eth), with price, payee, endpoint and code hash. Back in Claude, `find_services` now lists it. `check_service` gives four green ✓. | "This is a market, not a store. Here a second seller lists their own service. It becomes a name under invoka.eth with the same four promises. Buyers find it immediately and check it exactly like ours. Their reputation is the name." |
| 9 | 2:50–3:05 | Run trail card: "Funded by a Uniswap swap" with the swap tx before the payment tx. | "If the agent is short of USDC, it buys exactly what it needs on Uniswap, an exact-output swap, in the same run and just before it pays." |
| 10 | 3:05–3:20 | `/approvals`: the agent's top-up request from the Bloxchain governed account; the owner clicks Approve and signs once; the status moves to "approved and paid". | "Its budget sits in a Bloxchain governed account. The agent's role can only ask for a top-up, never move money or approve itself. A human approves with one signature." |
| 11 | 3:20–3:35 | Title card: "Invoka: agents that check what they buy before they pay." Below: invoka.eth · the live URL · the GitHub repo. | "ENS for the promise, x402 for the payment, and an agent that won't pay when the two disagree. That's Invoka." |

## Fallbacks

- If Claude's tool calls are slow, record shot 3 in the CLI instead: `pnpm --dir ens check-service explain-tx.invoka.eth`, then `pnpm --dir ens run-service explain-tx.invoka.eth …`.
- If the local web app isn't available for shot 6, `tamper-demo.mjs code` prints the same checklist in the terminal. The terminal version is enough for the scene.
- Keep the honest control (`tamper-demo.mjs honest`, four ✓) ready in case a judge asks whether the check ever passes locally.
