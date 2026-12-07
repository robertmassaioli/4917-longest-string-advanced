# 024: Passwordless email sign-in with Better Auth magic links

**Status:** Implemented  
**Created:** 2026-12-07

## Decision

Use Better Auth Magic Link as the only email sign-in method. Do not store
password hashes for application accounts. People enter an email address and
receive a five-minute, one-use link. Opening the link verifies control of the
address, creates a user on first sign-in, and starts a session. Existing Google
and GitHub sign-in remains available for identities already created with those
providers.

Keep the stable application account mapping and existing guest-claim rules.
Do not merge accounts based on matching email addresses. Local mail is captured
by Mailpit; AWS sends through the configured transactional SMTP sender. The
magic-link token is stored hashed and consumed atomically.

## Web sequence

```mermaid
sequenceDiagram
    actor Person
    participant Browser as Browser / React
    participant API as App API + Better Auth
    participant DB as Auth and account database
    participant Mail as Mailpit locally / transactional sender in AWS
    participant Inbox as Person's email inbox

    Person->>Browser: Enter email and request a sign-in link
    Browser->>API: POST /api/auth/sign-in/magic-link
    API->>DB: Rate-limit request and store hashed, expiring one-use token
    API->>Mail: Send link using the configured public origin
    Mail->>Inbox: Deliver or capture the message
    API-->>Browser: Show generic check-your-email confirmation
    Person->>Inbox: Open the sign-in message
    Inbox-->>Person: Display the one-use link
    Person->>Browser: Open link at /api/auth/magic-link/verify
    Browser->>API: GET verification link with guest cookie if available
    API->>DB: Atomically consume token and resolve or create verified user
    API->>DB: Create Better Auth session and set HttpOnly session cookie
    API->>DB: Map user to stable application account ID
    opt A valid initiating guest cookie is present
        API->>DB: Link that guest under existing membership rules
    end
    API-->>Browser: Redirect to the app
    Browser->>API: GET /api/account/session
    API-->>Browser: Return minimal signed-in account state
```

Expired, invalid, or already consumed links do not create a session. A link
opened in a different browser cannot claim a guest session whose cookie is not
present there. The browser displays a generic response after link requests so
it does not reveal whether an address already has an account.

## Implementation

- Configure Better Auth's `magicLink` plugin in local SQLite and AWS DynamoDB
  profiles, with a five-minute expiry, hashed token storage, and a limit of
  five requests per 60 seconds.
- Send links using Mailpit locally and the AWS SMTP configuration in deployed
  environments. Trusted origins and callback URLs derive from the configured
  app origin.
- Map verified Better Auth sessions to stable application account IDs after
  `/magic-link/verify`; preserve guest-membership authorization behavior.
- Replace the password, sign-up, forgot-password, and reset-password UI with a
  single email-link form. New accounts are created after the recipient opens
  the link.
- Seed local fixtures through the same Better Auth magic-link verification
  endpoint. `auth:magic-link -- --email ...` prints a five-minute bearer link
  only for an existing verified user in the local database.
- On local auth startup, null any legacy account password hashes while keeping
  user records, verified email identities, provider identities, sessions, and
  stable account mappings.
- For existing AWS data, review the target table and run the one-off migration:

  ```sh
  BETTER_AUTH_TABLE=<table> npm --prefix web/aws run auth:remove-passwords -- --apply
  ```

  It removes legacy password-hash attributes from Better Auth account records.
  This is an explicit operator action and is not run against deployed AWS data
  during application startup.

## Security and operations

- The email inbox is the proof of identity. Anyone who opens the link can sign
  in as that address; links are short-lived bearer credentials and must not be
  logged or forwarded.
- Better Auth consumes verification records atomically. The pinned DynamoDB
  adapter's `consumeOne` operation conditionally deletes the record, so at most
  one concurrent verification succeeds.
- Use HTTPS and secure, HttpOnly, same-site cookies for AWS and ngrok. Local
  plain HTTP uses the local cookie settings.
- Email access scanners may open links before the recipient. If this becomes a
  reported problem, add a same-origin confirmation interstitial before token
  redemption.
- The AWS credential cleanup command needs scan and update access to the
  Better Auth table. Run it with a deployment-specific least-privilege role,
  after checking the target table; retain the script output with deployment
  records.

## Local workflow

Start Mailpit with `npm --prefix web/local run mailpit`, enable email auth with
`P18_EMAIL_AUTH_ENABLED=true npm --prefix web/local start`, and provision fixtures
with `npm --prefix web/local run auth:seed-dev-users`. To get a link for a verified
fixture, use:

```sh
npm --prefix web/local run auth:magic-link -- --email new-volunteer@example.test
```

The command is restricted to the local profile and a database under this
worktree. Open the printed URL in the browser configured for the same origin.
Normal sign-in requests deliver the message to Mailpit.

## Scope boundaries

- No email/password sign-in, password reset, or stored credential hash.
- No numeric email codes, SMS, passkeys, or multi-factor authentication.
- No automatic account merging by email.
- No public endpoint that returns a sign-in URL and no production fixture
  provisioning command.
- Existing Google/GitHub sign-in remains available for existing provider
  accounts; migrating provider creation to Better Auth is separate work.
