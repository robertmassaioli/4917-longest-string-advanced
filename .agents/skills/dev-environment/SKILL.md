---
name: dev-environment
description: Start, stop, inspect, or generate a development sign-in link for this repository's branch-specific Cloudflare Tunnel, local API, and Vite app.
---

# Branch-specific development environment

Use the repository script to manage the complete local development environment. Do not configure ngrok or manually duplicate the branch hostname and environment variables.

From the repository root, or by invoking the script through its repository-relative path:

- Start or refresh all services with `./scripts/dev-environment.sh start`.
- Inspect state and ports with `./scripts/dev-environment.sh status`.
- Stop only this worktree's managed services with `./scripts/dev-environment.sh stop`.
- Print a short-lived sign-in link for a seeded development user with `./scripts/dev-environment.sh magic-link --email <fixture-email>`.

The script derives `4917-<branch-slug>.rmdev.uk`, reuses or creates the matching named Cloudflare tunnel, assigns free API and Vite ports so multiple worktrees can run at once, configures the public origin and local email authentication, seeds local development accounts, starts the API and Vite app, and verifies that the public HTTPS site responds. On macOS it registers per-worktree LaunchAgents so services stay alive after the command exits; it stores their plists, ports, logs, and tunnel routing config in the ignored `.dev-environment/` directory. Cloudflare credentials stay in the user's `~/.cloudflared` directory.

If `cloudflared` has no local login certificate, the script starts `cloudflared tunnel login` and waits for the account authorization flow. The zone `rmdev.uk` must be active in Cloudflare. Never print, commit, or copy tunnel credential files or tokens into the repository.

Report the generated HTTPS URL, branch, local ports, and the script command to stop the environment. If startup fails, inspect `.dev-environment/*.log` and report the failing prerequisite or service clearly.
