# How AI agents use Invoka

For the hosted demo, follow the [Vercel runbook](deployment.md). It exposes `run_demo` on the service's HTTP MCP endpoint and returns one synthetic peak-profile report. The examples below describe the local input and payment flow.

An agent gets a task such as *"identify the compounds in this GC-MS run: https://…/leaf-extract.mzML"*.
It does not know any API. It knows ENS, and it has one MCP server that reads ENS.

## The flow

```
agent                         ENS (read only)                         service API
  │ find_services("gcms identify")                                         │
  │──────────────► invoka.eth: xyz.invoka.services                    │
  │                gcms-identify.invoka.eth: description, agent-context │
  │◄────────────── [gcms-identify.invoka.eth, …]                        │
  │ describe_service("gcms-identify.invoka.eth")                         │
  │──────────────► all records ───────────────► GET reports, GET manifest ─►│
  │◄────────────── runs: 12, last run: …, code matches ENS: true           │
  │ run_service(name, [file URL])                                          │
  │──────────────► xyz.invoka.service.run ──► POST run-from-urls ───────►│
  │◄──────────────────────────────────────────── report (hashes + summary) │
```

1. **Find.** The LLM picks a service from `description` and `agent-context`. `agent-context` is plain text written for an LLM: what the service does, what input it takes and how to call it.
2. **Check.** The agent reads the service's track record: how many runs, recent report hashes, and whether the code hash on ENS matches the code the endpoint says it runs. It can refuse a service with no history or a code mismatch.
3. **Pay (x402).** Paid services publish a price (`xyz.invoka.price`), a payment record (`xyz.invoka.payment`: x402, network, token) and a payee (`addr`) on ENS. The service answers 402 with a `PAYMENT-REQUIRED` header. With `AGENT_PRIVATE_KEY` set, the agent pays only if that request matches the ENS records and its cap (`AGENT_MAX_PER_RUN`), signs an EIP-3009 USDC authorization and retries with `PAYMENT-SIGNATURE`. Without a key, `run_service` returns `payment_required`. The web app uses the same agent through `pnpm concierge` (`ens/src/concierge.ts`), so the key lives only in `ens/.env`.
4. **Run.** The run URL comes from ENS, never from the prompt. Inputs are public file URLs (agents cannot upload files through MCP).
5. **Use the report.** The summary (top peaks, matches, comparison verdict) is small enough for the LLM to reason about. `result_url` points to the full JSON if needed. The input and result hashes let anyone check later that this result came from these files.

## Two MCP servers, two roles

| | Directory MCP (`ens/src/mcp.ts`) | Service MCP (`api/`, `/mcp`) |
| --- | --- | --- |
| Where it runs | Next to the agent (stdio) | On the service host (HTTP) |
| Knows about | Any service under a parent ENS name | Only its own services |
| How the agent finds it | Installed once | URL from the `agent-endpoint[mcp]` record |
| Tools | `find_services`, `describe_service`, `run_service` | `list_services`, `quote`, `run_service`, `get_reports`, `get_report` |

Use the **directory MCP** for the demo: "my agent found a service by ENS name, checked it, used it".
The **service MCP** is what a third-party agent connects to after reading `agent-endpoint[mcp]` from ENS. It is the standard way an ENS name points to an agent.

## Setup

Claude Code (directory MCP, stdio):

```bash
claude mcp add invoka -- pnpm --dir /path/to/invoka/ens mcp
```

Claude Code (service MCP, HTTP):

```bash
claude mcp add --transport http gcms https://<api-host>/mcp
```

On the API host, set `MCP_ALLOWED_HOSTS=<api-host>`. Without it, `/mcp` only accepts requests addressed to `localhost`, which protects against DNS rebinding.

Other agents (any MCP client, or none) can do the same with any ENS library:

```ts
import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { normalize } from "viem/ens";

const client = createPublicClient({ chain: sepolia, transport: http() });
const list = await client.getEnsText({ name: normalize("invoka.eth"), key: "xyz.invoka.services" });
const ctx = await client.getEnsText({ name: normalize("gcms-identify.invoka.eth"), key: "agent-context" });
```

## Example prompt

> Use the invoka tools. Find a service that identifies compounds in GC-MS data, check its track record,
> then run it on https://example.org/leaf-extract.mzML and list the five largest peaks with their likely compounds.

Expected tool calls: `find_services("gcms identify")` → `describe_service("gcms-identify.invoka.eth")` → `run_service(...)`.

## What comes next

- Agents that *publish* services: an agent proposes a new analysis, and the owner adds it as a new subname.
- Signed reports, with their hashes recorded on chain (resolver events or a small contract), so the track record does not depend on the API host.
- Subnames owned by other labs (UserRegistry), so third parties can list their own services under the same parent.
