# Web application and services

The browser client and its local service are grouped here:

- [`browser/`](browser/README.md) contains the React/Vite client, browser workers, Storybook, and Playwright suites.
- [`local/`](local/README.md) contains the local HTTP runtime, SQLite adapters, development email authentication, and fixture commands. From the repository root, run it with `bun run --cwd web/local start`.

Portable domain contracts remain in the top-level `coordinator/` and `shared/` directories and are used by the local service.
