import type { Hex } from "viem";
import { a2aCall } from "./a2a.js";
import { a2a, agentRecord, delegate, erc8004, loadFleet, snapshot, standards, subnames } from "./agents.js";
import { callService, describeService, findServices, trackRecord } from "./discovery.js";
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
  run <ens-name> [url...]    run a demo sample or pass public mzML URLs (pays with x402 when AGENT_PRIVATE_KEY is set)

ENSv2 agent fleet (Sepolia). Each prints a simulated dry run; add --send to broadcast:
  snapshot                    every record of the parent and its agents, and how each name resolves
  subnames [--send]           subname registry for the parent; register every agent in it
  erc8004 [--send]            ERC-8004 identity for every agent (registration file on-chain)
  standards [--send]          ENSIP-25 links, ENSIP-31 payment preference, Base Sepolia addresses
  delegate [--send]           let the buyer agent's key set one record (Enhanced Access Control)
  agent-record [--send] [--tx 0x…] [--service name]   the agent records a purchase with its own key
  a2a [--send]                after the deploy: agent-endpoint[a2a], code hash and ERC-8004 files with A2A
  verify [name...]            end-to-end proof: name → records → endpoints → code → identity → payment

A2A client:
  a2a-call <ens-name> [sample | url... | question] [--card <agent-card-url>]
                              find the agent card on ENS, then quote or run over A2A (pays with x402)`;

const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
/** Positional arguments, without --flags and their values. */
const positional = (...flags: string[]) =>
  args.filter((a, i) => !a.startsWith("--") && !flags.includes(args[i - 1] ?? ""));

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
      return print(await a2aCall(name, rest, option("--card")));
    }
    case "verify":
      return verify(await loadFleet(), args.filter((a) => !a.startsWith("--")));
    case "run": {
      if (!args[0]) throw new Error("run needs an ENS name");
      return print(await callService(args[0], args.slice(1), undefined, process.env.GOAL));
    }
    default:
      console.log(usage);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
