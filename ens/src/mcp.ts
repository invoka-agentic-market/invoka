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
import { callJsonService, callService, describeService, findServices, trackRecord } from "./discovery.js";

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
  "run_service",
  {
    description:
      "Run a service found on ENS. Resolves its run URL from ENS and sends public mzML file URLs. " +
      "Paid services use x402: this agent checks the 402 request against the service's ENS records " +
      "(addr, price, payment network and token) and its spending cap, then pays from its own key " +
      "(AGENT_PRIVATE_KEY). Without a key, returns payment_required. Returns a report with a summary, payment, input/result hashes and a link to the full result.",
    inputSchema: {
      name: z.string().describe("ENS name of the service"),
      file_urls: z.array(z.string().url()).default([]).describe("Public mzML URLs. Omit for a bundled demo sample."),
      noise_threshold_percent: z.number().min(0).max(100).optional(),
      goal: z.string().optional().describe("What the user wants to learn (used by the AI report)"),
    },
  },
  async ({ name, file_urls, noise_threshold_percent, goal }) =>
    json(await callService(name, file_urls, noise_threshold_percent, goal)),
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
