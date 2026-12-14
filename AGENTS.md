# Repository guidance

## AI planning proposals

- Before creating a proposal in `ai-planning/`, run `bun run ai-planning/validate-proposals.ts --next` and use the returned number in the filename and heading.
- Name proposals `NNN-short-description.md`, include a `Created` date, and keep the sequence consecutive.
- After creating or renaming a proposal, run `bun run ai-planning/validate-proposals.ts` and resolve any reported numbering errors.
- The validator checks filenames, duplicate numbers, and gaps; it does not verify chronological creation order.

## Local HTTPS development environment

Use `./scripts/dev-environment.sh start` to detect the current branch, create or reuse its `4917-<branch>.rmdev.uk` Cloudflare Tunnel, choose free local API and Vite ports, set the local auth/origin environment, seed the development accounts, and start the services. It requires `cloudflared` installed and authenticated, and `rmdev.uk` active in Cloudflare DNS. The script stores local logs and process state in the ignored `.dev-environment/` directory.

Use `./scripts/dev-environment.sh status` to inspect the running environment and `./scripts/dev-environment.sh stop` to stop only the services launched for this worktree. To print a short-lived link for a seeded local account with the correct HTTPS callback, run `./scripts/dev-environment.sh magic-link --email new-volunteer@example.test`. The login page also provides **Get a development link (no email)**. These local shortcuts use seeded test identities and should not be used with real accounts or real data.
