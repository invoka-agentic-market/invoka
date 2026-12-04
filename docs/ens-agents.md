# ENSv2 agents

How Invoka's agents live on ENSv2 (Sepolia): what is on chain, the commands that put it there, the limits, and what remains after the next deploy. The [README](../README.md#ensv2-agents-proof-for-judges) lists every transaction.

## On chain

| What | Where |
| --- | --- |
| Parent name | `labagents.eth` in the ENSv2 ETHRegistry `0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4`, owner `0x3bcb88c92F45035b401F592534f766E7aEdD3535` |
| Subname registry | UserRegistry proxy `0x4e4Df6f64e5127E068008644B60a867c259cAE6c`, deployed through the VerifiableFactory with the salt the ENS docs use: `keccak256(abi.encode(keccak256("UserRegistry"), namehash, 0))` |
| Resolver | PermissionedResolver `0xb04b17f17A9ea5F0dF3AAf03F56210889262BB5A`, the same one for the parent and every agent |
| ERC-8004 Identity Registry | `0x8004A818BFB912233c491871b3d84c89A494BD9e`, agents #11577 to #11580 |
| Agent names | `gcms-profile`, `gcms-identify`, `gcms-compare` (owned by the payee) and `concierge` (owned by the buyer agent's wallet `0xa888841a5eF670Fe103BD050a6386800daAA8A94`) |

The ENSv2 addresses come from the deployment the ENS docs pin (ensdomains/contracts-v2, `contracts/docs/addresses/sepolia.md`). The repository's own `deployments/sepolia` folders are a different deployment.

The agent names are registered with an empty role bitmap. Their owners hold the name, but only the parent's owner, who holds every role on the registry, can change a name's resolver or registry.

## Commands

Run them from `ens/`. Each one reads the current state, simulates its transactions in order with `eth_simulateV1`, and prints every record of the parent and the agents before and after. It refuses to send if a record it is not meant to change would change. With `--send`, it simulates the remaining transactions again before each one, waits for each receipt, logs it to `ens/deployments/sepolia.json`, and reads everything back. Running a command again once its work is done sends nothing.

| Command | Transactions | Signer | Gas used on Sepolia |
| --- | --- | --- | --- |
| `pnpm subnames` | deploy the registry, register 4 names, set the registry's parent, point the parent at it (7) | owner | 2.7M |
| `pnpm erc8004` | register 4 agents with their registration files, set the buyer's agent wallet (5) | owner, plus an EIP-712 signature from the agent | 13.1M |
| `pnpm standards` | one resolver `multicall` with 10 new records | owner | 1.3M |
| `pnpm delegate` | `grantSetterRoles` for `xyz.invoka.last-purchase`, 0.0005 SepoliaETH for the agent's gas (2) | owner | 0.46M |
| `pnpm agent-record` | `setText` on `concierge.labagents.eth` | the buyer agent | 0.82M |
| `pnpm verify` | none: the end-to-end check | | |
| `pnpm snapshot` | none: every record and where each name resolves from | | |

At 0.01 to 0.02 gwei, the whole sequence cost about 0.0004 SepoliaETH in fees, plus the 0.0005 SepoliaETH sent to the agent. Sepolia now charges more gas for new state, so a first write costs more than on mainnet today.

`snapshot` and the dry runs need an RPC that supports `eth_simulateV1` (Alchemy does). Set it as `RPC_URL` in `ens/.env`. `verify` works with viem's default public RPCs.

Each ERC-8004 registration file is generated from the name's ENS records (description, web, MCP and A2A endpoints) and stored on chain as a `data:application/json;base64` URI. Agent ids are sequential, so `erc8004` simulates the registrations first to learn the ids each file must contain. If another registration lands in between, the command reports it, and a second run fixes the file with `setAgentURI`. When an agent's ENS records change, `pnpm erc8004 --send` updates its file the same way.

## Enhanced Access Control

`grantSetterRoles(setText(0x, "xyz.invoka.last-purchase", ""), agent)` gives the agent's address `ROLE_SET_TEXT` on one resource, the hash of that key. The `delegate` dry run simulates three writes from the agent's address. Its own record succeeds. A price change on `gcms-profile` and a description change on `concierge` both revert with `EACUnauthorizedAccountRoles`.

Limit: the PermissionedResolver scopes a setter grant to the key, not to the name. The agent can therefore set `xyz.invoka.last-purchase` on any name this resolver serves, but it cannot set any other key on any name. Giving the agent its own resolver would scope the grant to one name. That costs a resolver deploy and a resolver change on `concierge.labagents.eth`.

Each agent write is about 0.82M gas, around 0.00001 SepoliaETH at today's prices. After its first two writes, the agent has about 0.00048 SepoliaETH left.

## The web app writes the record after a paid run

`recordPurchaseOnEns(purchase)` in `web/src/lib/ens.ts` signs `setText` on the agent's own name with `AGENT_PRIVATE_KEY`. It is off unless `AGENT_ENS_UPDATES=1`, and it never throws. It was tested once against Sepolia (README transaction 17). To turn it on:

1. In `web/src/app/api/run/route.ts`, after a paid run settles, call it with the settlement transaction. That file is outside the ENS work:

   ```ts
   import { recordPurchaseOnEns } from "@/lib/ens";
   // after the x402 settlement succeeded (variable names are illustrative):
   const ensTx = await recordPurchaseOnEns({ service: entry.name, amount: entry.price ?? "", tx: settlement.transaction as `0x${string}` });
   ```

   It returns after the transaction is sent, without waiting for the receipt.
2. On Vercel, set `AGENT_ENS_UPDATES=1`. `RPC_URL` must be a Sepolia RPC, and `AGENT_PRIVATE_KEY` is already set for x402.
3. Keep some SepoliaETH on `0xa888841a5eF670Fe103BD050a6386800daAA8A94`.

## Code hash

`xyz.invoka.code` is the SHA-256 over `gcms.py`, `comparison.py`, `mona.py` and `services.py` in `api/app` (names and contents, in that order). The A2A work added `agent-endpoint[a2a]` to the record set in `services.py`, so the hash changes from `9a18103d…` to `1730b9a7…` with the next deploy. `pnpm a2a --send` publishes the new hash together with the A2A records (below). If any of those files changes again, run `pnpm publish-records --dry-run` and `pnpm publish-records`, then `verify`.

## A2A

Each service is also an A2A agent. The API serves:

| What | Where |
| --- | --- |
| Agent Card (A2A 1.0, readable by 0.3 clients) | `GET /services/{label}/.well-known/agent-card.json` |
| JSON-RPC endpoint | `POST /services/{label}/a2a` |

- **Spec.** A2A 1.0.0 (`SendMessage`, `GetTask`, `CancelTask`, ProtoJSON enums such as `TASK_STATE_COMPLETED`). The endpoint also accepts the 0.3 names (`message/send`, `tasks/get`, `tasks/cancel`) and answers in the 0.3 shape. The card lists both versions in `supportedInterfaces` and keeps the 0.3 `url` field.
- **Quote.** A message without files gets a message with the price and the x402 payment requirements.
- **Run.** A message with file URLs (a data part `{"file_urls": [...]}`, URL or file parts, or URLs in text) creates a task. On a paid service the task waits in `TASK_STATE_INPUT_REQUIRED` with `x402.payment.status: payment-required` and `x402.payment.required` (the A2A x402 extension, v0.2 standalone flow). The client sends the signed payment on the same task as `x402.payment.payload` with `payment-submitted`. The server then takes the same verify, run, settle path as `run-from-urls`. The task completes with the report as an artifact and the receipt in `x402.payment.receipts`. A failed run is not charged, and a rejected payment leaves the task waiting with `payment-failed`.
- **Free sample.** `gcms-profile` also has a `sample` skill: send `sample` to run the bundled synthetic sample for free.
- **State.** Tasks finish within the request, so there is no streaming or push. The task id carries the request, so the paid follow-up works on any serverless instance. `GetTask` only knows tasks this instance has handled.
- **Concierge.** The buyer agent has no card. It only spends its own wallet, so serving it to anyone would let them spend that wallet. It is an A2A client instead: `pnpm a2a-call <name> …` finds the card through `agent-endpoint[a2a]`, gets a quote or runs the service, and pays with x402 after checking the ENS price and payee.

Try it locally (API on `:8000`, run from `ens/`):

```bash
pnpm a2a-call gcms-profile.labagents.eth --card http://localhost:8000/services/gcms-profile/.well-known/agent-card.json "What does a run cost?"
pnpm a2a-call gcms-profile.labagents.eth --card http://localhost:8000/services/gcms-profile/.well-known/agent-card.json sample
pnpm a2a-call gcms-profile.labagents.eth --card http://localhost:8000/services/gcms-profile/.well-known/agent-card.json https://…/run1.mzML
```

The last command stops at the payment request unless `AGENT_PRIVATE_KEY` is set. After the deploy and `pnpm a2a --send`, drop `--card`: the card is found on ENS.

## After the next deploy

1. **Deploy** this branch, so the live site serves the agent cards and the new code hash.
2. **Check:** `curl https://invoka-iota.vercel.app/services/gcms-profile/.well-known/agent-card.json`
3. **Dry run, then send** from `ens/` in a checkout of the deployed commit: `pnpm a2a`, then `pnpm a2a --send`. This sends 4 owner transactions, about 3.9M gas: one resolver `multicall` with `agent-endpoint[a2a]` and `xyz.invoka.code` on the three services, then `setAgentURI` for agents #11577 to #11579, whose files then list the A2A card. `--send` refuses until the live site serves the three cards and this checkout's code hash.
4. **Verify:** `pnpm verify`. It now also fetches each card and asks for a quote over A2A, which must match the ENS price.
5. **Live paid run.** With `AGENT_ENS_UPDATES=1`, a paid run also updates `xyz.invoka.last-purchase`, and `verify` checks the new payment. Over A2A: `AGENT_PRIVATE_KEY=… pnpm a2a-call gcms-profile.labagents.eth <public mzML URL>` (0.50 USDC).

## Undo

- Resolution: `ETHRegistry.setSubregistry(tokenId("labagents"), 0x0)` brings back wildcard resolution through the parent's resolver. The records do not change.
- Delegation: `revokeRoles(resource, ROLE_SET_TEXT, agent)` on the resolver.
- ERC-8004: `setAgentURI` with `"active": false` in the file.
