# ENSv2 agents

How Invoka's agents live on ENSv2 (Sepolia): what is on chain, the commands that put it there, the A2A proof run and the limits. The [README](reference.md#ensv2-agents-proof-for-judges) lists every transaction.

## On chain

| What | Where |
| --- | --- |
| Parent name | `invoka.eth` in the ENSv2 ETHRegistry `0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4`, owner `0x3bcb88c92F45035b401F592534f766E7aEdD3535` |
| Subname registry | UserRegistry proxy `0xBb4a72aae6E70C63bd5c273dA1A938e48d2b23ce`, deployed through the VerifiableFactory with the salt the ENS docs use: `keccak256(abi.encode(keccak256("UserRegistry"), namehash, 0))` |
| Resolver | PermissionedResolver `0x4B568140aA27D223065e61163f4127F73c9D1Fdf`, the same one for the parent and every agent |
| Namespaces | `agents.invoka.eth` for users' own buyer agents ([below](#per-user-agents)) and `market.invoka.eth` for third-party services ([market.md](market.md)), each with its own subname registry |
| ERC-8004 Identity Registry | `0x8004A818BFB912233c491871b3d84c89A494BD9e`, agents #11577 to #11580, #11675 and #11680 |
| Agent names | `gcms-profile`, `gcms-identify`, `gcms-compare`, `ld50-fit`, `explain-tx` (owned by the payee) and `concierge` (owned by the buyer agent's wallet `0xa888841a5eF670Fe103BD050a6386800daAA8A94`) |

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
| `pnpm agent-record` | `setText` on `concierge.invoka.eth` | the buyer agent | 0.82M |
| `pnpm a2a` | one resolver `multicall` with `agent-endpoint[a2a]` and `xyz.invoka.code` on the 3 services, `setAgentURI` for agents #11577 to #11579 (4) | owner | 3.9M |
| `pnpm a2a-call` | none from the owner: an A2A run, paid with x402 on Base Sepolia; then the agent's `setText` when `AGENT_ENS_UPDATES=1` | the buyer agent | 0.13M |
| `pnpm verify` | none: the end-to-end check (68 checks) | | |
| `pnpm snapshot` | none: every record and where each name resolves from | | |

At 0.01 to 0.02 gwei, the whole sequence cost about 0.0004 SepoliaETH in fees, plus the 0.0005 SepoliaETH sent to the agent. Sepolia now charges more gas for new state, so a first write costs more than on mainnet today.

`snapshot` and the dry runs need an RPC that supports `eth_simulateV1` (Alchemy does). Set it as `RPC_URL` in `ens/.env`. `verify` works with viem's default public RPCs.

Each ERC-8004 registration file is generated from the name's ENS records (description, web, MCP and A2A endpoints) and stored on chain as a `data:application/json;base64` URI. Agent ids are sequential, so `erc8004` simulates the registrations first to learn the ids each file must contain. If another registration lands in between, the command reports it, and a second run fixes the file with `setAgentURI`. When an agent's ENS records change, `pnpm erc8004 --send` updates its file the same way.

## Enhanced Access Control

`grantSetterRoles(setText(0x, "xyz.invoka.last-purchase", ""), agent)` gives the agent's address `ROLE_SET_TEXT` on one resource, the hash of that key. The `delegate` dry run simulates three writes from the agent's address. Its own record succeeds. A price change on `gcms-profile` and a description change on `concierge` both revert with `EACUnauthorizedAccountRoles`.

Limit: the PermissionedResolver scopes a setter grant to the key, not to the name. The agent can therefore set `xyz.invoka.last-purchase` on any name this resolver serves, but it cannot set any other key on any name. Giving the agent its own resolver would scope the grant to one name. That costs a resolver deploy and a resolver change on `concierge.invoka.eth`.

The agent's first write to a new value cost 0.82M gas. Overwriting the record costs about 0.13M gas. On December 4 the agent still had about 0.00049 SepoliaETH, enough for many more writes.

## The agent writes the record after a paid run

Both buyer paths write `xyz.invoka.last-purchase` on `concierge.invoka.eth` after a settled payment, signed with the agent's own key. Both are off unless `AGENT_ENS_UPDATES=1`, and neither can fail the run: the run is already paid.

- **A2A client** (`pnpm a2a-call`, `ens/src/cli.ts`). After a completed, paid A2A task it takes the settlement transaction from `x402.payment.receipts`, checks it on Base Sepolia against the service's ENS price and payee, simulates the write, sends it and reads it back (the same steps as `pnpm agent-record`). Without `AGENT_ENS_UPDATES=1` it prints the `agent-record` command instead. Tested live on December 4 (below).
- **Web app** (`web/src/app/api/run/route.ts` calls `recordPurchaseOnEns` in `web/src/lib/ens.ts`). It returns after the transaction is sent, without waiting for the receipt, and adds a step with the Etherscan link to the run. `AGENT_ENS_UPDATES=1` is set on Vercel. The helper was tested once against Sepolia on December 4, under the earlier test parent name (log in `ens/deployments/sepolia-labagents.json`). A live paid run in the hosted app has not been recorded yet.

Keep some SepoliaETH on `0xa888841a5eF670Fe103BD050a6386800daAA8A94`.

## Code hash

`xyz.invoka.code` is the SHA-256 over `gcms.py`, `comparison.py`, `mona.py`, `pubchem.py`, `services.py`, `library.py`, `doseresponse.py`, `txexplain.py` and `spectral_library/gcms_ei_library.json` in `api/app` (names and contents, in that order; the list is in `code_sha256()` in `services.py`). The last file is the spectral library's sidecar and holds the library file's SHA-256, so the hash also pins the library version (`library.py` refuses a library file that does not match it). One hash covers every service, so any change to those files changes it on all of them. After such a deploy, run `pnpm publish-records --dry-run` and `pnpm publish-records` against the deployed API, then `verify`. Until the new hash is on ENS, or while ENS names code the live site does not run yet, the buyer agent refuses to pay: check 2 of its four checks.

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

Try it against the live site (run from `ens/`; the card is found on ENS through `agent-endpoint[a2a]`):

```bash
pnpm a2a-call gcms-profile.invoka.eth "What does a run cost?"   # quote
pnpm a2a-call gcms-profile.invoka.eth sample                    # free bundled sample
pnpm a2a-call gcms-profile.invoka.eth https://raw.githubusercontent.com/invoka-agentic-market/invoka/master/api/app/fixtures/invoka-synthetic.mzML.gz
```

The last command stops at the payment request unless `AGENT_PRIVATE_KEY` is set. With it, the agent pays 0.50 USDC. Add `AGENT_ENS_UPDATES=1` to also record the purchase on its ENS name. For a local API, add `--card http://localhost:8000/services/gcms-profile/.well-known/agent-card.json`.

## A2A on chain and live (December 4, 2026)

The A2A records were first published and tested under the earlier test parent name, then carried over to `invoka.eth` on December 5 with the rest of the records (see [the transaction list](reference.md#ensv2-agents-proof-for-judges)). What the December 4 run showed:

1. **Check.** The agent cards answered with HTTP 200, and the live `/ens/records` published the same code hash as the checkout.
2. **Publish.** `pnpm a2a --send`: one resolver `multicall` with `agent-endpoint[a2a]` and `xyz.invoka.code`, and `setAgentURI` for the three service agents. The command refuses to send if any other record would change.
3. **Free run over A2A.** `pnpm a2a-call gcms-profile.<parent> sample` read the card URL from ENS, and the task completed with [report b183e75b5129ab7d](https://invoka-iota.vercel.app/reports/b183e75b5129ab7d).
4. **Paid run over A2A.** `AGENT_ENS_UPDATES=1 pnpm a2a-call gcms-profile.<parent> <public mzML URL>`:
   - The task waited in `TASK_STATE_INPUT_REQUIRED` with `payment-required` for 0.50 USDC to `0x3bcb…3535` on Base Sepolia.
   - The agent checked that request against the ENS price, payee, network and token, signed it and sent it on the same task.
   - The service verified, ran and settled. The task completed with `payment-completed`, the receipt and [report c51411953eb64e1e](https://invoka-iota.vercel.app/reports/c51411953eb64e1e). Settlement: [0x98e50317…](https://sepolia.basescan.org/tx/0x98e503179461876253d294a2eecdecc0a4e9929bf73189836cd11065b0c8ea61) (0.50 USDC from the agent to the payee).
   - The agent then wrote the purchase to its own ENS name with its own key.
5. **Verify.** `pnpm verify` passed. It fetches each card, asks for a quote over A2A, and checks that the last purchase is a real 0.50 USDC payment to the payee on ENS.

On `invoka.eth` the buyer agent's `xyz.invoka.last-purchase` is empty until its first paid run there.

## Per-user agents

With `USER_AGENTS=1` on the web app, each signed-in user can have their own buyer agent, `<label>.agents.invoka.eth`, next to the house agent `concierge.invoka.eth`.

### On chain

| What | Where |
| --- | --- |
| Namespace | `agents.invoka.eth`, registered in `invoka.eth`'s registry `0xBb4a…23ce`, owner `0x3bcb…3535`, resolver `0x4B56…1Fdf` (a `description` record only) |
| Its subname registry | UserRegistry proxy [`0xFCaa6D66a293Fc19041d4E0B7BC452B983185C28`](https://sepolia.etherscan.io/address/0xFCaa6D66a293Fc19041d4E0B7BC452B983185C28). The owner holds every role. The registrar holds only `ROLE_REGISTRAR` |
| Registrar hot wallet | [`0x2E6d4c5a0E9dc97283Fb76686cF0aF4caF4290DC`](https://sepolia.etherscan.io/address/0x2E6d4c5a0E9dc97283Fb76686cF0aF4caF4290DC) (`ENS_REGISTRAR_KEY`). It holds no role on `invoka.eth`'s registry or resolver |
| Each agent name | Owned by the user's wallet, with `ROLE_SET_RESOLVER` (and its admin) on its token: the user may point it at another resolver. It expires with `agents.invoka.eth` |
| Each agent's resolver | Its own Permissioned Resolver, deployed by the registrar through the VerifiableFactory. Salt: `keccak256(abi.encode(keccak256("InvokaAgentResolver"), namehash, owner, agent))` |
| Test agents | `lab1.agents.invoka.eth`, the owner's own agent. The full flow was tested end to end on December 4 under the earlier test parent name ([reference](reference.md#your-own-agent)) |

### Why one resolver per name

The deployed Permissioned Resolver scopes a setter grant to a record key, not to a name: `decodeSetter(setText(name, key, ""))` returns the same resource whatever the name. A grant of `xyz.invoka.last-purchase` on a shared resolver would let one user's agent write that record on every other agent's name. So each agent name gets its own resolver, which serves only that name. The agent's grant then reaches only its own name.

The resolver is set up in one transaction, `deployProxy(PermissionedResolverImpl, salt, initialize(grants, calls))`:

- grants: the user's wallet gets every role. The VerifiableFactory, which calls `initialize`, gets `ROLE_SET_TEXT_ADMIN` for the next two calls.
- calls, run during `initialize` (no role is checked then): `addr` (ETH and Base Sepolia) = the agent's wallet, `description`, `url`, `xyz.invoka.role = buyer`, `xyz.invoka.max-per-run`, the `payment-preference` data record (USDC on Base Sepolia), then `grantSetterRoles(setText(0x, "xyz.invoka.last-purchase", ""), agent)` and `revokeRootRoles(ROLE_SET_TEXT_ADMIN, factory)`.

Read back after creation: the user holds every role, the registrar, the factory and the agent hold no root role, and the agent holds only `ROLE_SET_TEXT` on the `last-purchase` key.

### Commands

Run them from `ens/`. The registrar key is read from `ENS_REGISTRAR_KEY` or `../web/.env.agents` (git-ignored).

| Command | Transactions | Signer |
| --- | --- | --- |
| `pnpm user-agents` | deploy the namespace registry, register `agents.invoka.eth`, set the registry's parent, a `description` record, 0.003 SepoliaETH to the registrar (5) | owner |
| `pnpm user-agent <label> --owner 0x… --agent 0x… [--max-per-run 1.00]` | the agent's resolver, the name, 0.00005 SepoliaETH to the agent (3), the same steps as `POST /api/agents` | registrar |

Both dry-run first, refuse to send if any existing record of `invoka.eth`, the services or the concierge would change, and simulate writes that must revert. The dry run of `pnpm user-agent <label> --owner 0x… --agent 0x…` shows:

- The agent can write `xyz.invoka.last-purchase` on its own name.
- The agent cannot change its own `xyz.invoka.max-per-run` or `description`, nor write `last-purchase` on `concierge.invoka.eth`.
- Another user's agent cannot write `last-purchase` on this name.
- The registrar cannot change the agent's records, point the name at another resolver, or register it again.
- The registrar cannot change `gcms-profile`'s price or the concierge's description, point `gcms-profile` at another resolver, or register a name under `invoka.eth`.
- The user can change their agent's limit.

Each refused write reverts with `EACUnauthorizedAccountRoles` (or `LabelAlreadyRegistered`).

### The web app

- `POST /api/agents {label, maxPerRun}` checks the label (3 to 20 of `a-z`, `0-9` and single hyphens, no reserved words), that the name is free on ENS, and that the wallet has no agent yet. It makes a key, stores it encrypted, then registers the name. The three Sepolia transactions take about a minute. A creation that stopped half-way continues when the user posts again.
- `GET /api/agents?label=` checks a name. `GET /api/agents/me` shows the user's agent and balances. `POST /api/agents/me/withdraw` sends all USDC, then the ETH minus gas, to the owner's wallet.
- `getAgentFor(session)` (`web/src/lib/buyer.ts`) returns the user's agent once its name is registered to the user, else the house agent. The limit is the `xyz.invoka.max-per-run` record (the user owns it), never above `USER_AGENT_MAX_CAP` (default 2.00 USDC).
- Keys: AES-256-GCM, key from `AGENT_KEYS_SECRET` (HKDF-SHA256), the owner and agent address as additional data. Stored at `invoka-agents/<environment>/<wallet>.json` in the private Blob store, or in `web/.user-agents/` (git-ignored, mode 600) for local runs without Blob. Written once, before any transaction.
- Swaps and withdrawals take a per-agent lock (per server instance). Registrar transactions run one at a time per instance.
- Only the house agent asks the Bloxchain account for top-ups. A user funds their own agent.

`web/scripts/user-agent-e2e.mjs` runs the whole flow against a running app (sign-in, create, fund from the house agent, one paid run, withdraw). `node --test scripts/user-agents.test.mjs` covers key encryption, label rules and the limit.

### Limits

- The server holds the agents' keys. A server compromise together with `AGENT_KEYS_SECRET` would expose the funds in agents. Keep balances small; this is test money on testnets.
- There is no key export. Withdraw is the way out.
- Creation is rate-limited per server instance only (about 10 per 10 minutes, one try per wallet every 30 seconds). The registrar pays about 3.5M gas plus 0.00005 SepoliaETH per agent; it stops creating below 0.0003 SepoliaETH.
- Agent records in Blob are kept per environment: an agent made on a Preview deployment is not seen in Production, but its ENS name is taken.
- Withdraw leaves a little ETH dust (gas reserve) and does not move the agent's Sepolia ETH. A withdrawal during a paid run can make that run's settlement fail; the run is then not charged.
- Locks and the rate limit live in one server instance. Two Vercel instances could send registrar transactions at the same time; a nonce clash is retried once, then the user posts again.
- The Blob storage path was not exercised in this test (local folder only).
- Agent names have no ERC-8004 identity yet.

## Undo

- Resolution: `ETHRegistry.setSubregistry(tokenId("invoka"), 0x0)` brings back wildcard resolution through the parent's resolver. The records do not change.
- Delegation: `revokeRoles(resource, ROLE_SET_TEXT, agent)` on the resolver.
- ERC-8004: `setAgentURI` with `"active": false` in the file.
- Per-user agents: unset `USER_AGENTS` (everyone uses the house agent again). To stop the registrar on chain, `revokeRootRoles(ROLE_REGISTRAR, 0x2E6d…90DC)` on `0xFCaa…5C28` (owner).
