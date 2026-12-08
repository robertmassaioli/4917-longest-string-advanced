# Web application and services

The browser client and its server deployments are grouped here:

- [`browser/`](browser/README.md) contains the React/Vite client, browser workers, Storybook, and Playwright suites.
- [`local/`](local/README.md) contains the local HTTP runtime, SQLite adapters, development email authentication, and fixture commands. From the repository root, run it with `npm --prefix web/local start`.

The AWS backend and deployment templates are currently removed. Portable domain contracts remain in the top-level `coordinator/` and `shared/` directories for the browser and local runtime, and can support a future server adapter.
