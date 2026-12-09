# Length-16 Campaign Network Traffic Estimate

**Updated:** 2026-12-09

## Scope and assumptions

This estimates the application JSON bodies for a complete length-16 campaign
under the ideal double-validation path:

- The 16-nibble space is divided into complete nine-nibble suffix ranges,
  each named by one seven-nibble prefix.
- Each range gets exactly two successful assignments: the original and its
  replay. There are no lease expiries, invalid submissions, tie-break jobs,
  or further retries.
- Lease requests ask for the maximum of 10 assignments, and the server fills
  every request except the final partial batch.
- The representative payload sizes below use UUID-length identifiers, the
  evaluator labels `sem-3` and `build-8`, and one winning candidate in each
  result. Winner sets can be larger, so this is a baseline, not a strict upper
  bound.
- Sizes are uncompressed JSON body bytes. HTTP headers, TLS framing, and
  transport compression are excluded.

## Number of assignments and responses

There are `16^7 = 268,435,456` seven-nibble prefixes. Each identifies a full
`16^9 = 68,719,476,736` candidate suffix range. Double validation therefore
needs:

| Item | Count |
| --- | ---: |
| Candidate ranges | 268,435,456 |
| Successful assignments and result submissions | 536,870,912 |
| Lease responses, with up to 10 assignments in each | 53,687,092 |
| Submission receipt responses, one per accepted submission | 536,870,912 |
| Total server responses for leasing and receipts | 590,558,004 |

The lease-response count is `ceil(536,870,912 / 10)`. The last response carries
two assignments. This counts the replay as the second validation job, not as a
timeout retry.

## JSON traffic estimate

Representative current JSON sizes were measured with compact `JSON.stringify`
encoding:

| Message body | Sample bytes |
| --- | ---: |
| One assignment | 388 |
| Lease response with 10 assignments | 3,925 |
| One submitted result, including assignment and content hash | 962 |
| One receipt response, including the echoed result | 701 |

Applying these sizes gives the following rounded campaign totals:

| Direction and message | Approximate bytes | Decimal size |
| --- | ---: | ---: |
| Server → clients: lease assignments | 210,721,832,960 | 210.7 GB |
| Clients → server: result submissions | 516,469,817,344 | 516.5 GB |
| Server → clients: submission receipts | 376,346,509,312 | 376.3 GB |
| **Both directions combined** | **1,103,538,159,616** | **1.10 TB** |

The server-to-client portion is about **587.1 GB**. Actual totals depend on
winner-set sizes and identifier lengths. Submission and receipt messages repeat
some assignment/result data, respectively.

## Protobuf comparison

There is no protobuf schema in the current protocol, so this is a modeled
estimate rather than a measurement. A compact protobuf schema could encode
UUID identifiers as 16 raw bytes instead of 36-character text, content hashes
as 32 bytes instead of 64 hexadecimal characters, candidate prefixes as a
28-bit integer, numeric counts/IDs/generations as `uint64` varints, expiry
timestamps as integer time values, and fixed message kinds as endpoint context
rather than repeated strings. Evaluator identity strings would remain strings.

Under those choices, a plausible encoding is roughly **100–120 bytes per
assignment**, **240–300 bytes per submitted result envelope**, and **160–220
bytes per receipt** for the one-winner example. That corresponds to roughly
**65–75% fewer uncompressed body bytes** than the JSON sample. Using a central
estimate of 70% savings:

| Measure | Approximate size |
| --- | ---: |
| Current JSON body traffic | 1.10 TB |
| Modeled protobuf body traffic | 0.33 TB |
| **Expected savings** | **0.77 TB (about 70%)** |

Treat the protobuf result as an order-of-magnitude planning estimate. A real
`.proto` schema and serialization benchmark should replace it before making a
transport decision. If HTTP compression is enabled, JSON's repeated property
names and strings compress well, so the actual network-byte savings from
protobuf would be smaller than this uncompressed comparison. Large winner tie
sets add payload in either format; protobuf's per-winner savings would depend
on the numeric ID and score encoding.

## Relevance of `leaseGeneration`

The result currently repeats its assignment's lease generation, and the
receipt echoes the result. The JSON property and one-digit value occupy about
21 bytes each time. Across 536,870,912 jobs, that is approximately **11.3 GB
per direction** or **22.5 GB combined**, before compression. The assignment
already carries the generation, so this field is a useful candidate for
removal from the result contract if the server continues validating the result
against its attached assignment.
