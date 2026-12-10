# 031: Protocol Buffers for application transport

Created: 2026-12-09

## Status

Accepted for implementation. This is a fully breaking protocol change. The application is not in
production, so the implementation may replace the current JSON API in one
coordinated change without supporting old clients or migrating stored
production data.

### Accepted implementation decisions

- **Q1 A:** App-owned data APIs use Protobuf; provider redirects and callbacks
  keep standard HTTP. Better Auth's own `/api/auth/*` JSON/form protocol is an
  explicit named exception because the library owns that protocol boundary.
- **Q2 B:** Use the standard Google `protoc` compiler, its official
  `protoc-gen-js` plugin, and the `google-protobuf` runtime. Generation is
  pinned to `protoc 36.2` and checked-in `.proto` files remain authoritative.
- **Q3 A:** Keep HTTPS methods and resource-oriented routes under `/api/v1/`
  and exchange binary Protobuf messages with the `application/protobuf` media
  type.

## Purpose

Use Protocol Buffers (Protobuf) as the binary message encoding for the
application's data APIs. Define every application request and response in
versioned `.proto` schemas, generate the TypeScript/JavaScript message types,
and make browser and server code use those generated types at their network
boundary.

Protobuf is the message encoding; HTTPS remains the network transport. This
proposal keeps the current request/response model and endpoint responsibilities
while replacing JSON API bodies with binary Protobuf bodies. It does not
introduce a separate RPC server or require HTTP/2, gRPC, or a proxy.

“Everything” means all application-owned API data exchanged between the web
client, local server, and any future coordinator service. HTTP headers, URLs,
cookies, static files, email content, and browser redirects remain their
standard HTTP or text forms. OAuth provider redirects and callbacks, in
particular, must continue to use the protocol those providers require. The
app-owned session and data endpoints around those flows use Protobuf. Better
Auth's own magic-link request/response remains in its required JSON/form
protocol as an explicit named exception.

## Goals

- Make schemas the single source of truth for request and response shapes.
- Encode API requests, responses, and structured errors as Protobuf binary.
- Use generated types in both browser and server code, while retaining
  application-level validation for values and cross-field rules.
- Remove JSON API compatibility paths in one breaking change.
- Keep result equality independent of Protobuf byte ordering.
- Preserve the current lease, submission, account, leaderboard, and validation
  behavior while changing the wire representation.
- Measure the real bandwidth and browser bundle impact before claiming savings.

The existing [length-16 campaign network traffic estimate](notes/length-16-campaign-network-traffic.md)
models 65–75% smaller bodies for candidate-range assignments, submissions,
and receipts. That estimate is a useful starting point, but it does not cover
every account, authentication, leaderboard, error, or administration message
in this proposal. Measure those before stating an all-application savings
figure.

## Non-goals

- Replacing HTTPS, HTTP methods, status codes, cookies, or browser navigation.
- Storing Protobuf bytes in SQLite as the source of truth. The database may
  continue storing normalized domain values and JSON text where that is the
  existing storage choice.
- Treating a successfully decoded message as valid, authorized, complete, or
  trustworthy.
- Hashing serialized Protobuf bytes to compare submissions.
- Supporting mixed JSON and Protobuf clients after the breaking cutover.

## Proposed transport contract

Keep resource-oriented HTTP routes and methods. For application data endpoints:

- Requests with bodies use `Content-Type: application/protobuf`.
- Clients request binary messages with `Accept: application/protobuf`.
- Successful responses with bodies use `Content-Type: application/protobuf`.
- Empty responses remain empty and use their ordinary HTTP status.
- HTTP status codes continue to express broad transport outcomes. A non-empty
  error response uses a shared Protobuf `ApiError` message with a stable error
  code, human-readable message, retryability, and optional field violations.
- Reject JSON bodies and unsupported content types with `415 Unsupported
  Media Type`. Reject unsupported API versions with a clear `400` or `404`
  response; do not guess a schema from an untrusted body.

Use a new versioned API base path such as `/api/v1/`. Do not put a redundant
`protocolVersion` field in every message: the route selects the schema version,
and the generated message type defines the payload. Keep assignment lease
generation because it fences stale work; this proposal does not remove domain
fields merely because Protobuf makes them cheaper.

### Endpoint coverage

| Area | Application messages to define |
| --- | --- |
| Public data | Campaign list, contribution leaderboard, winner leaderboard, personal winners |
| Account | Session state, alias update, account settings or identity state used by the app |
| Guest and development access | Guest-session creation and the app-owned development magic-link helper |
| Runs | Create, read status, pause, resume, stop, and paged receipt/evidence reads |
| Candidate ranges | Lease request and outcome, assigned-prefix response, candidate-range submission, submission receipt |
| Administration | Trust, reliability, adjudication, and review messages as those APIs are added |
| Errors | Shared `ApiError` and field-level validation details |

Better Auth's `/api/auth/*` magic-link and sign-out operations retain their
library-required JSON/form protocol. This is the accepted named exception to
the Protobuf application-data rule. App-owned guest-session, development
magic-link helper, account-session, alias, and other data endpoints use the
versioned Protobuf API. Provider-start routes and provider callbacks that
perform browser redirects remain conventional HTTP endpoints.

## Message schema design

Create a versioned schema tree such as `shared/proto/longest_string/v1/` and
generate TypeScript/JavaScript code as part of the repository's normal build.
The checked-in `.proto` files are authoritative; generated code is reproducible
and must not be edited by hand. Browser and server should share the generated
types and use the same runtime.

Use separate request and response messages for each operation rather than one
large untyped envelope. Use shared nested messages for repeated structures
such as evaluator identity, lease metadata, candidate-range assignments,
pagination, and errors. Keep field numbers stable once assigned. When a field
is removed, reserve its number and name instead of reusing either.

Use numeric Protobuf types for numeric domain values:

- Candidate IDs, counts, scores, generations, and timestamps use an explicitly
  selected 64-bit integer representation. Generated TypeScript code must
  preserve the full unsigned 64-bit range without passing through JavaScript
  `number`.
- Prefixes may use a 32-bit integer because seven hexadecimal nibbles fit in
  28 bits; document the nibble ordering and leading-zero behavior.
- UUIDs use a documented 16-byte representation or a canonical string
  consistently. Do not mix encodings between endpoints.
- Expiry timestamps use a documented integer epoch unit or a shared timestamp
  message; do not transmit locale-formatted time strings.
- Winner data is a repeated `LengthResult` message containing effective
  program length, that length's best score, and all tied candidate IDs. Do not
  use a Protobuf map where stable iteration or canonical ordering is required.
- Pagination cursors remain opaque to clients and are carried in a bytes or
  string field with a documented encoding.

The exact field numbering and final schemas belong in the implementation
proposal or implementation change after Q1–Q3 below are decided. This proposal
sets the rules without freezing premature field numbers.

### Example shape

This sketch communicates the intended representation; it is not the final
schema or assigned field numbering:

```proto
syntax = "proto3";

package longest_string.v1;

message SubmitCandidateRangeRequest {
  string submission_id = 1;
  AssignedCandidateRange assignment = 2;
  CandidateRangeResult result = 3;
}

message CandidateRangeResult {
  string job_id = 1;
  string campaign_id = 2;
  string run_id = 3;
  uint64 lease_generation = 4;
  EvaluatorIdentity evaluator = 5;
  OutcomeCounts outcomes = 6;
  repeated LengthResult winners_by_length = 7;
}

message LengthResult {
  uint32 effective_program_length = 1;
  uint64 best_score = 2;
  repeated uint64 winning_candidate_ids = 3;
}
```

The submitted result has no fixed campaign `length` field and no client-sent
content hash. The assignment identifies the range and campaign length. The
server validates the result against that assignment and derives its own
integrity digest if needed.

## Validation and equality

Generated Protobuf decoders establish that bytes can be parsed as a message;
they do not establish business validity. After decoding, the server must still
check authentication and ownership, required field presence, numeric bounds,
assignment identity, lease token and expiry, range coverage, outcome totals,
winner membership, each winner's effective length, and the complete tied
winner set.

Do not compare, hash, or persist raw serialized Protobuf bytes as the canonical
meaning of a result. Protobuf field order is not a stable semantic contract.
Instead, decode and validate, normalize into the domain model, and compare the
canonical range findings: evaluator identity, outcomes, and each effective
length's best score plus sorted complete winner-ID set. Server-side integrity
digests must be generated from a separately specified canonical domain
representation or replaced with an equivalent immutable receipt check.

Set explicit size, nesting, and repeated-field limits before decoding. A result
with an enormous repeated winner list must be rejected before it can consume
unbounded memory. Keep HTTP body limits and authorization checks in place.

## Versioning and breaking cutover

Because there are no production clients, make a coordinated cutover:

1. Add the versioned Protobuf schemas, generator, and shared browser/server
   runtime.
2. Replace all application API request and response encoders/decoders with the
   generated message types.
3. Move API routes to the new versioned path and enforce the Protobuf media
   types. Remove JSON parsing and JSON success bodies from those routes.
4. Update browser requests, local upload queue records, auth adapters, test
   fixtures, and service-to-service calls in the same change.
5. Rebuild and run the local service from the new worktree. Old tabs and saved
   upload-queue records are not compatible; clear or explicitly discard those
   local development records as part of the cutover.
6. Verify there is no application API JSON fallback. JSON used for static
   manifests, build metadata, or database internals should be evaluated
   separately and must not be confused with API transport.

Do not add dual protocol operation or data migration. A stale browser bundle
should fail with an understandable unsupported-version/media-type error and
reload the current app. When a future incompatible schema is required, add a
new API version instead of changing the meaning of an existing field number.

## Implementation outline

1. Choose the JS/TS Protobuf runtime and code generator. The candidate should
   support browser ESM, Node/Bun, full-range 64-bit values, reproducible
   generation, and a small enough browser bundle.
2. Add schemas for shared domain types, errors, and the existing route groups.
3. Add a shared transport helper that encodes typed requests, decodes typed
   responses, maps `ApiError`, and rejects wrong content types or malformed
   messages.
4. Convert the server route layer to decode Protobuf before calling the
   existing application services. Keep business rules independent of HTTP and
   Protobuf decoding.
5. Convert browser API clients and queued submissions. Store a versioned
   decoded payload or encoded bytes consistently; do not mix old JSON records
   with new binary records.
6. Wrap Better Auth where feasible and keep only protocol-mandated redirect or
   callback mechanics outside the Protobuf message exchange.
7. Convert all route, contract, and browser fixtures; add malformed-wire,
   unknown-field, required-field, wrong-media-type, size-limit, and
   cross-language round-trip coverage.
8. Record representative JSON and Protobuf request/response sizes and browser
   bundle changes. Include lease batches, submissions with multiple effective
   length buckets, large tied winner sets, leaderboard pages, errors, and
   auth/session messages.

## Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| Generated schema and runtime add build and dependency complexity | Pin the compiler/runtime, make generation reproducible, and verify generated files in CI |
| JavaScript silently loses precision for large integers | Use generated 64-bit representations that preserve `uint64`; convert to decimal text only at domain/storage boundaries |
| Browser bundle increases despite smaller messages | Measure compressed bundle output and choose the generator/runtime based on an actual browser build |
| Protobuf presence/default semantics hide omitted values | Use explicit presence where omission differs from zero/empty, then validate before domain conversion |
| Arbitrary or malicious binary inputs consume resources | Enforce byte, nesting, and repeated-field limits before expensive business validation |
| Engineers treat parse success as validation | Keep server-side domain parsing and state-machine checks as required gates |
| Raw Protobuf bytes appear suitable for equality or hashing | Define semantic canonicalization separately and test cross-runtime field-order independence |
| Better Auth and OAuth flows require conventional redirects or their own formats | Place an explicit adapter at the boundary and document exceptions instead of pretending every HTTP interaction is a Protobuf body |
| Protobuf saves fewer bytes than the model predicts | Measure full representative traffic, including headers, compression, and winner-set variation |

## Open questions

### Q1. How much of authentication must use Protobuf?

**Why it matters:** Better Auth and OAuth include browser redirects, callbacks,
cookies, and provider-specific exchanges. A literal binary-only endpoint
policy could conflict with those mechanisms or create an unnecessary custom
auth adapter.

**Worked example:** The browser requests a Better Auth magic link using its
existing JSON/form protocol, follows an OAuth provider-start route, receives a
provider callback, then loads its account session through the app-owned
Protobuf API. The Better Auth request/response and OAuth handoff are named
protocol boundaries; the app-owned session response is Protobuf.

**Options:**

- **A — Protobuf for app-owned data APIs, standard HTTP for redirects/provider callbacks, and Better Auth's required JSON/form exchange (recommended):** Keeps app-owned data messages typed while respecting library and OAuth protocol boundaries.
- **B — Add Protobuf adapters around every auth operation where the library permits:** Maximizes consistency but adds custom integration work and still cannot encode redirects or provider traffic as Protobuf.
- **C — Keep all Better Auth browser endpoints in their existing format:** Minimizes auth risk but leaves a larger JSON/form exception surface.

### Q2. Which generator and runtime should the implementation use?

**Why it matters:** The generated API, 64-bit integer representation,
tree-shaking, browser compatibility, and Bun/Node support depend on this
choice.

**Worked example:** A seven-nibble prefix is 28 bits, but a candidate ID and
range count can use the full unsigned 64-bit domain. A runtime that converts
those values to JavaScript `number` can silently corrupt assignments or
results.

**Options:**

- **A — Use a modern TypeScript/JavaScript Protobuf generator/runtime with full `uint64` preservation and ESM output (recommended):** Fits the browser/server codebase and gives one generated API across both environments.
- **B — Use Google's JavaScript generator and bundle its runtime:** Uses Google's implementation but may require more bundler and TypeScript integration work.
- **C — Implement or hand-maintain codecs:** Avoids a generated runtime dependency but creates substantial correctness and maintenance risk.

### Q3. Should the service use binary Protobuf over the existing HTTP routes or adopt an RPC protocol?

**Why it matters:** Protobuf defines message encoding but not endpoint routing,
streaming, or RPC semantics. Changing both encoding and interaction style at
once would make the migration broader.

**Worked example:** Leasing ten candidate ranges and submitting one range are
ordinary request/response operations. The browser can send their Protobuf
messages with `fetch` over HTTPS, while an RPC framework would add generated
service stubs and possibly proxy or framing requirements.

**Options:**

- **A — Keep HTTP methods and resource routes; send Protobuf message bodies (recommended):** Smallest breaking change and preserves current request/response behavior.
- **B — Adopt a Protobuf RPC framework such as Connect or gRPC-Web:** Provides service definitions and generated clients, but changes routing/framing and may add server or proxy constraints.
- **C — Use gRPC between services and a separate browser protocol:** Can fit future internal service traffic but gives the browser and service a split architecture now.

## References

- [Protocol Buffers language guide](https://protobuf.dev/programming-guides/proto3/) — field numbers, field presence, and schema evolution rules.
- [Protocol Buffers encoding guide](https://protobuf.dev/programming-guides/encoding/) — wire encoding and the warning that serialized field order is not stable.
- [Protocol Buffers for ECMAScript](https://github.com/bufbuild/protobuf-es) — candidate generated TypeScript/JavaScript runtime and compiler plugin; selection remains open in Q2.

## Recommendation

Use Protobuf binary messages for every application-owned API request and
response, keep HTTPS and the current resource-oriented HTTP interaction model,
and make one breaking cutover. Use generated TypeScript/JavaScript types with
full-width integer safety, validate every decoded message in the domain layer,
and keep OAuth redirects and provider callbacks as explicit HTTP integration
boundaries. Select the generator after a small browser/server compatibility
spike, then define the final schemas. Compare results semantically after
normalization; never rely on raw Protobuf byte equality.

## Acceptance criteria

- Every application-owned data API request and response has a versioned schema.
- Browser and server use reproducibly generated types and a shared documented
  wire contract.
- Candidate IDs and counts preserve the full unsigned 64-bit range.
- Candidate-range results carry per-effective-length scores and complete tied
  winner IDs, with no repeated campaign length or client-supplied content hash.
- The server rejects malformed, oversized, unauthorized, expired, incomplete,
  or semantically inconsistent messages before changing state.
- Cross-worker agreement is independent of Protobuf field ordering and
  repeated winner ordering.
- There is no JSON fallback for the versioned application API.
- Better Auth's required magic-link/sign-out JSON/form exchange and OAuth
  redirects/callbacks are documented integration boundaries; other app-owned
  data around them uses Protobuf.
- Traffic and browser bundle measurements are recorded for representative
  normal and large-result payloads.
