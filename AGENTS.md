# Repository guidance

## AI planning proposals

- Before creating a proposal in `ai-planning/`, run `bun run ai-planning/validate-proposals.ts --next` and use the returned number in the filename and heading.
- Name proposals `NNN-short-description.md`, include a `Created` date, and keep the sequence consecutive.
- After creating or renaming a proposal, run `bun run ai-planning/validate-proposals.ts` and resolve any reported numbering errors.
- The validator checks filenames, duplicate numbers, and gaps; it does not verify chronological creation order.

## Local magic-link login URLs

To run the local service behind HTTPS and generate a development sign-in URL:

1. Build the local runtime once with `npm --prefix web/local run build:runtime` (install dependencies first with `npm --prefix web/local ci` and `npm --prefix web/browser ci` if needed).
2. Start ngrok against the IPv4 loopback listener: `ngrok http http://127.0.0.1:8000`. Copy its HTTPS URL. Use `127.0.0.1` explicitly because the service listens there; `localhost` can resolve to IPv6 and reach a different local service.
3. Start the service with email auth enabled and the exact ngrok origin:

   ```sh
   P18_PUBLIC_ORIGIN=https://<ngrok-host> P18_EMAIL_AUTH_ENABLED=true npm --prefix web/local start
   ```

   Keep both ngrok and the service running. Start Mailpit with `npm --prefix web/local run mailpit` if testing the login form's email delivery.
4. Seed the verified local fixtures and generate a five-minute, single-use URL for one of them:

   ```sh
   P18_PUBLIC_ORIGIN=https://<ngrok-host> npm --prefix web/local run auth:seed-dev-users
   P18_PUBLIC_ORIGIN=https://<ngrok-host> npm --prefix web/local run auth:magic-link -- --email new-volunteer@example.test
   ```

   The magic-link command prints the URL. Open it using the same HTTPS origin. These commands use the local profile and local SQLite database; they do not send the generated link by email.
   For browser sign-in, use the login page's **Get a development link (no email)** button instead. Enter either seeded fixture email; opening the resulting link in the same browser preserves and links its guest session. This local-only shortcut is limited to the two seeded accounts and can be disabled with `P18_DEV_MAGIC_LINKS_ENABLED=false`.
