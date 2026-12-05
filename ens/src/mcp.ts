/**
 * MCP server for AI agents: "find a service by ENS name, check it, use it".
 *
 * Add to Claude Code:  claude mcp add invoka -- pnpm --dir <path>/ens mcp
 * Each tool reads ENS, so the agent never needs a hard-coded service URL.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { defaultParent } from "./config.js";
import { callJsonService, callService, checkOnly, describeService, findServices, trackRecord } from "./discovery.js";

const server = new McpServer({ name: "invoka-ens", version: "0.2.0" });
const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });

server.registerTool(
  "find_services",
  {
    description:
      `Find services published as ENS names under a parent name (default ${defaultParent}). ` +
      "Returns each service's ENS name, description and agent-context.",
    inputSchema: {
      query: z.string().optional().describe("Words that must appear, e.g. 'gcms identify'"),
      parent: z.string().optional().describe("Parent ENS name to search under"),
    },
  },
  async ({ query, parent }) =>
    json(
      (await findServices(query, parent ?? defaultParent)).map((s) => ({
        name: s.name,
        description: s.records.description,
        agent_context: s.records["agent-context"],
      })),
    ),
);

server.registerTool(
  "describe_service",
  {
    description:
      "Read all ENS records of a service and its track record: number of past runs, recent " +
      "report hashes, and whether the running code matches the code hash published on ENS.",
    inputSchema: { name: z.string().describe("ENS name, e.g. gcms-profile.invoka.eth") },
  },
  async ({ name }) => {
    const info = await describeService(name);
    return json({ ...info, track_record: await trackRecord(info) });
  },
);

server.registerTool(
  "check_service",
  {
    description:
      "Run the buyer agent's four pre-payment checks on a service without paying: (1) the ENS name " +
      "resolves to a payee, price and token, (2) the code hash on ENS equals the hash the service " +
      "reports for the code it runs, (3) the 402 terms (price, payee, network, token) equal the ENS " +
      "records, (4) the price is within the agent's cap. Each check shows the ENS value and the " +
      "service's value. run_service runs the same checks and refuses to pay if any fails.",
    inputSchema: { name: z.string().describe("ENS name, e.g. gcms-profile.invoka.eth") },
  },
  async ({ name }) => json(await checkOnly(name)),
);

server.registerTool(
  "run_service",
  {
    description:
      "Run a service found on ENS. Resolves its run URL from ENS and sends public file URLs, or for text " +
      "services (the xyz.invoka.service record says input \"text\", e.g. explain-tx) an input object. " +
      "Paid services use x402: before signing, this agent runs four checks (name resolves, running " +
      "code hash equals ENS, 402 price/payee/network/token equal ENS, within its cap). If any fails it " +
      "returns refused: true with each check and signs nothing; otherwise it pays from its own key " +
      "(AGENT_PRIVATE_KEY). Without a key, returns payment_required. Returns a report with a summary, payment, input/result hashes and a link to the full result.",
    inputSchema: {
      name: z.string().describe("ENS name of the service"),
      file_urls: z.array(z.string().url()).default([]).describe("Public mzML URLs. Omit for a bundled demo sample."),
      noise_threshold_percent: z.number().min(0).max(100).optional(),
      goal: z.string().optional().describe("What the user wants to learn (used by the AI report)"),
      input: z
        .record(z.string(), z.string())
        .optional()
        .describe('Text services only, e.g. explain-tx: {"tx_hash": "0x…", "chain": "base-sepolia"} (chain optional).'),
    },
  },
  async ({ name, file_urls, noise_threshold_percent, goal, input }) =>
    json(await callService(name, file_urls, noise_threshold_percent, goal, input)),
);

server.registerTool(
  "call_service",
  {
    description:
      "Call a third-party service found on ENS (its xyz.invoka.service record says input \"json\", e.g. names under " +
      `market.${defaultParent}). Sends {"input": ...} to the run URL from ENS. Paid with x402 after the same ENS checks ` +
      "as run_service. Third-party code hashes are declared by the seller, not verified.",
    inputSchema: {
      name: z.string().describe("ENS name of the service, e.g. ens-profile.market.invoka.eth"),
      input: z.union([z.string(), z.record(z.string(), z.unknown())]).describe("Text or a JSON object, as the service's agent-context says"),
    },
  },
  async ({ name, input }) => json(await callJsonService(name, input)),
);

await server.connect(new StdioServerTransport());
