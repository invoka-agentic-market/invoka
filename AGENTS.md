# Working on Invoka

Read [deployment.md](docs/deployment.md) before changing hosted configuration or ENS records.
Read [sponsor-demo.md](docs/sponsor-demo.md) before working on the ENS, ParticleCS or Uniswap demo.

- `api/` owns GC-MS execution, report storage, service manifests and the HTTP MCP tools. `ens/` owns read-only discovery and the owner-run publisher. `web/` owns the Next.js UI and browser-facing API.
- Keep the hosted demo restricted to the bundled synthetic sample. Preserve the local analysis and wallet flow when changing shared routes.
- Work concurrently on separate branches or worktrees. For two agents, have one own `api/` and `ens/`, and the other own `web/`. Agree on the manifest endpoints and report JSON before changing either. Have one agent own `vercel.json`, environment changes, deployment and the end-to-end check.
- Use the deployment URL and Git commit from the runbook when comparing behavior. If you change an endpoint, tool name, payload or published hash, verify the browser, HTTP and MCP paths and rerun the ENS preview.
- Keep Vercel, wallet and RPC credentials in their respective environments. The publisher dry run is read-only. The ENS owner reviews and signs any resolver change locally.
- Keep sponsor work on reviewable branches. Use the sponsorship runbook's statuses when describing readiness. A draft ENS record, an unsigned payload and a mined receipt represent different stages of the demo.

Run `cd api && .venv/bin/python -m pytest`, `pnpm --dir web build` and `pnpm --dir ens typecheck` before deploying shared changes.
