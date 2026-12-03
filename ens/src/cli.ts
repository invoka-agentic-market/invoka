import { callService, describeService, findServices, trackRecord } from "./discovery.js";
import { fetchRecordSet, publish, setupResolver } from "./publish.js";

const [command, ...args] = process.argv.slice(2);
const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));

const usage = `Usage:
  records                     show the records the API wants on ENS
  setup-resolver              one-time: give the parent name its own Permissioned Resolver
  publish [--dry-run]         write changed records to ENS
  find [words...]             list services under the parent name (optional text filter)
  describe <ens-name>         records + track record of one service
  run <ens-name> <url...>     call a service with public mzML URLs (PAYMENT_TX=0x... for paid ones)`;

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
    case "run": {
      if (args.length < 2) throw new Error("run needs an ENS name and at least one file URL");
      const tx = process.env.PAYMENT_TX;
      return print(await callService(args[0], args.slice(1), undefined, tx));
    }
    default:
      console.log(usage);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
