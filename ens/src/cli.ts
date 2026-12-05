import type { Hex } from "viem";
import { a2aCall, settlementTx } from "./a2a.js";
import { a2a, agentRecord, delegate, erc8004, loadFleet, snapshot, standards, subnames } from "./agents.js";
import { callJsonService, callService, checkOnly, describeService, findServices, trackRecord } from "./discovery.js";
import { delistService, listService, marketNamespace } from "./market.js";
import { userAgent, userAgentsNamespace } from "./user-agents.js";
import { verify } from "./verify.js";
import { fetchRecordSet, publish, setupResolver } from "./publish.js";

const [command, ...args] = process.argv.slice(2);
const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));

const usage = `Usage:
  records                     show the records the API wants on ENS
  setup-resolver              one-time: give the parent name its own Permissioned Resolver
  publish [--dry-run]         write changed records to ENS
  find [words...]             list services under the parent name (optional text filter)
  describe <ens-name>         records + track record of one service
  check <ens-name>            the buyer agent's four pre-payment checks (name, code hash, 402 terms, cap); never pays
  run <ens-name> [url...]    run a demo sample or pass public mzML URLs (pays with x402 when AGENT_PRIVATE_KEY is set
                              and every check passes; prints the refusal otherwise)
  run <ens-name> key=value   text services, e.g. run explain-tx.invoka.eth tx_hash=0x… chain=base

ENSv2 agent fleet (Sepolia). Each prints a simulated dry run; add --send to broadcast:
  snapshot                    every record of the parent and its agents, and how each name resolves
  subnames [--send]           subname registry for the parent; register every agent in it
  erc8004 [--send]            ERC-8004 identity for every agent (registration file on-chain)
  standards [--send]          ENSIP-25 links, ENSIP-31 payment preference, Base Sepolia addresses
  delegate [--send]           let the buyer agent's key set one record (Enhanced Access Control)
  agent-record [--send] [--tx 0x…] [--service name]   the agent records a purchase with its own key
  a2a [--send]                after the deploy: agent-endpoint[a2a], code hash and ERC-8004 files with A2A
  user-agents [--send]        owner: agents.<parent> with its own registry; the registrar may only register there
  user-agent <label> --owner 0x… --agent 0x… [--max-per-run 1.00] [--send]
                              registrar: one user's agent name, with its own resolver (as the web app does)
  market [--send]             owner: market.<parent> for third-party services; the registrar may only
                              register names there and set its roster
  list-service <label> --owner 0x… --endpoint https://… --price 0.05 --description "…"
               [--payee 0x…] [--mcp url] [--a2a url] [--code sha256] [--source url] [--send]
                              registrar: list one seller's service (its unpaid 402 must match first)
  delist-service <label> [--send]   registrar: take a label off the market roster
  call <ens-name> <input>     call a third-party service with JSON/text input (pays with x402)
  verify [name...]            end-to-end proof: name → records → endpoints → code → identity → payment

A2A client:
  a2a-call <ens-name> [sample | url... | question] [--card <agent-card-url>]
                              find the agent card on ENS, then quote or run over A2A (pays with x402);
                              with AGENT_ENS_UPDATES=1 the agent then records the purchase on its ENS name`;

const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
/** Positional arguments, without --flags and their values. */
const positional = (...flags: string[]) =>
  args.filter((a, i) => !a.startsWith("--") && !flags.includes(args[i - 1] ?? ""));

/**
 * After a paid run, the buyer agent writes the purchase to its own ENS name with its own key
 * (xyz.invoka.last-purchase, the one record it may set). On with AGENT_ENS_UPDATES=1, as in
 * the web app. The payment is checked on Base Sepolia against the service's ENS records
 * first. Never fails the run: the run is already paid and printed.
 */
async function recordPurchase(service: string, tx: Hex | null): Promise<void> {
  if (!tx) return;
  if (process.env.AGENT_ENS_UPDATES !== "1") {
    console.error(`\nTo record this purchase on ENS: AGENT_ENS_UPDATES=1, or pnpm agent-record --send --service ${service} --tx ${tx}`);
    return;
  }
  const exitCode = process.exitCode;
  try {
    console.log("\nRecording the purchase on the buyer agent's ENS name:");
    await agentRecord(await loadFleet(), { send: true, service: service.toLowerCase(), tx });
  } catch (err) {
    console.error(`The purchase was paid but not recorded on ENS: ${err instanceof Error ? err.message.split("\n")[0] : err}`);
  } finally {
    process.exitCode = exitCode;
  }
}

async function main() {
  switch (command) {
    case "records":
      return print(await fetchRecordSet());
    case "setup-resolver":
      return setupResolver();
    case "publish":
      return publish({ dryRun: args.includes("--dry-run") });
    case "find": {
      const found = await findServices(args.join(" ") || undefined);
      if (found.length === 0) console.log("No services found.");
      for (const s of found) console.log(`${s.name}\n  ${s.records.description ?? ""}\n`);
      return;
    }
    case "describe": {
      if (!args[0]) throw new Error("describe needs an ENS name");
      const info = await describeService(args[0]);
      return print({ ...info, track_record: await trackRecord(info) });
    }
    case "snapshot":
      return snapshot(await loadFleet());
    case "subnames":
      return subnames(await loadFleet(), { send: args.includes("--send") });
    case "erc8004":
      return erc8004(await loadFleet(), { send: args.includes("--send") });
    case "standards":
      return standards(await loadFleet(), { send: args.includes("--send") });
    case "delegate":
      return delegate(await loadFleet(), { send: args.includes("--send") });
    case "agent-record":
      return agentRecord(await loadFleet(), {
        send: args.includes("--send"),
        tx: option("--tx") as Hex | undefined,
        service: option("--service"),
      });
    case "a2a":
      return a2a(await loadFleet(), { send: args.includes("--send") });
    case "a2a-call": {
      const [name, ...rest] = positional("--card");
      if (!name) throw new Error("a2a-call needs an ENS name");
      const result = await a2aCall(name, rest, option("--card"));
      if (result.refused) {
        console.error((result as { checklist?: string }).checklist);
        process.exitCode = 2;
        return;
      }
      print(result);
      return recordPurchase(name, settlementTx(result));
    }
    case "user-agents":
      return userAgentsNamespace(await loadFleet(), { send: args.includes("--send") });
    case "user-agent": {
      const [label] = positional("--owner", "--agent", "--max-per-run");
      const owner = option("--owner");
      const agent = option("--agent");
      if (!label || !owner || !agent) throw new Error("user-agent needs <label> --owner 0x… --agent 0x…");
      return userAgent(await loadFleet(), label, {
        send: args.includes("--send"),
        owner: owner as Hex,
        agent: agent as Hex,
        maxPerRun: option("--max-per-run") ?? "1.00",
      });
    }
    case "market":
      return marketNamespace(await loadFleet(), { send: args.includes("--send") });
    case "list-service": {
      const flags = ["--owner", "--endpoint", "--price", "--description", "--payee", "--mcp", "--a2a", "--code", "--source"];
      const [label] = positional(...flags);
      const owner = option("--owner");
      const endpoint = option("--endpoint");
      const price = option("--price");
      const description = option("--description");
      if (!label || !owner || !endpoint || !price || !description) {
        throw new Error("list-service needs <label> --owner 0x… --endpoint https://… --price 0.05 --description \"…\"");
      }
      return listService(await loadFleet(), label, {
        send: args.includes("--send"),
        owner: owner as Hex,
        payee: option("--payee") as Hex | undefined,
        endpoint,
        price,
        description,
        mcp: option("--mcp"),
        a2a: option("--a2a"),
        code: option("--code"),
        source: option("--source"),
      });
    }
    case "delist-service": {
      const [label] = positional();
      if (!label) throw new Error("delist-service needs <label>");
      return delistService(await loadFleet(), label, { send: args.includes("--send") });
    }
    case "call": {
      const [name, ...rest] = positional();
      if (!name) throw new Error("call needs an ENS name and an input");
      const text = rest.join(" ");
      let input: unknown = text;
      try {
        if (/^[[{]/.test(text)) input = JSON.parse(text);
      } catch {
        input = text;
      }
      const result = (await callJsonService(name, input)) as { refused?: boolean; checklist?: string; x402?: { settlement?: { transaction?: unknown } | null } };
      if (result.refused) {
        console.error(result.checklist);
        process.exitCode = 2;
        return;
      }
      print(result);
      const tx = result.x402?.settlement?.transaction;
      return recordPurchase(name, typeof tx === "string" && /^0x[0-9a-fA-F]{64}$/.test(tx) ? (tx as Hex) : null);
    }
    case "verify":
      return verify(await loadFleet(), args.filter((a) => !a.startsWith("--")));
    case "check": {
      if (!args[0]) throw new Error("check needs an ENS name");
      const result = await checkOnly(args[0]);
      console.log(result.checklist);
      if (!result.ok) process.exitCode = 2;
      return;
    }
    case "run": {
      if (!args[0]) throw new Error("run needs an ENS name");
      // key=value arguments are a text service's input (explain-tx tx_hash=0x… chain=base); others are file URLs.
      const rest = args.slice(1);
      const pairs = rest.filter((a) => /^[a-z_]+=/.test(a)).map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]);
      const input = pairs.length ? Object.fromEntries(pairs) : undefined;
      const out = (await callService(args[0], rest.filter((a) => !/^[a-z_]+=/.test(a)), undefined, process.env.GOAL, input)) as {
        refused?: boolean;
        checklist?: string;
      };
      if (out.refused) {
        console.error(out.checklist);
        process.exitCode = 2;
        return;
      }
      return print(out);
    }
    default:
      console.log(usage);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
