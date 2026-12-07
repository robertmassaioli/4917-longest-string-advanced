# Web application and services

The browser client and its server deployments are grouped here:

- [`browser/`](browser/README.md) contains the React/Vite client, browser workers, Storybook, and Playwright suites.
- [`local/`](local/README.md) contains the local HTTP runtime, SQLite adapters, development email authentication, and fixture commands. From the repository root, run it with `npm --prefix web/local start`.
- [`aws/`](aws/README.md) contains the AWS Lambda APIs, DynamoDB/S3/SQS adapters, and SAM templates. Its build and test commands run with `npm --prefix web/aws ...`.

Portable domain contracts remain in the top-level `coordinator/` and `shared/` directories because both server deployments use them.
