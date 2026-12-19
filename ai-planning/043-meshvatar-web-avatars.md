# 043: Meshvatar avatars in the web app

## Status

Accepted for implementation. Avatar thumbnails use a rounded-square squircle
shape.

## Summary

Replace the web app's remotely fetched RoboHash pictures with locally rendered,
deterministic Meshvatar thumbnails. Every avatar will use the same rounded-
square frame (a rounded rectangle, not a circle), including the account menu,
leaderboard, winner lists, and administrator account and audit views.

Keep the existing account `robohashId` values and API fields as stable avatar
seeds. Derive a SHA-256 digest in the browser, select Meshvatar parts from that
digest, and render the selected model into a square thumbnail. No user identifier
will be sent to an avatar provider, and this change does not require a database
migration.

## Current behavior

The web app constructs `https://robohash.org/<robohashId>.png?size=80x80` image
URLs in `views.jsx` and `admin-pages.jsx`. These remote requests can fail in the
user's browser and disclose the avatar seed to a third party. Styling varies by
surface: the leaderboard uses small rounded rectangles, while account and admin
avatars are circular. The native Qt client has its own UI and is outside this
proposal.

## Meshvatar integration research

The Meshvatar repository describes two relevant package entry points:

- The root `meshvatar` entry exports `selectMeshvatar` and its default catalog.
  It accepts a 64-character SHA-256 hex digest and deterministically selects
  ten component IDs and a palette. The selector has no runtime dependencies and
  does not import Three.js.
- The optional `meshvatar/models` entry exports
  `createMeshvatarAvatar(selection)`, which dynamically loads the selected
  model parts and returns a Three.js group with a `dispose()` method. Three.js
  is an optional peer dependency for this entry point.

The repository's own web app renders square previews with Three.js into one
shared WebGL renderer, captures each result as a PNG, removes the model, and
disposes per-avatar resources. Its `AvatarIconCanvas` demonstrates a React
integration and resource cleanup. We should use the model library for the
avatar itself, using a rounded-square squircle presentation throughout this
app: a rounded rectangle with clearly visible corners, never a circle. Keep the
same shape in the rendered image and its fallback.

At research time, npm reports `meshvatar@0.1.0` while the repository's main
branch declares `0.2.0`. Before implementation, verify that the published
package version has the required selector and model exports. Pin an available
release in the browser lockfile; do not depend on an unpinned Git branch. If the
needed API is only on the repository branch, publish a version first or agree
on a specific immutable commit and its maintenance implications.

## Goals

- Use Meshvatar models for all person/contributor avatars in the web app.
- Make every avatar a square image, including tiny winner-list avatars.
- Preserve the same avatar for an account across sessions, browsers, and pages.
- Render locally without requests to `robohash.org` or another avatar service.
- Keep rendering efficient on mobile and in long, scrollable account lists.
- Show a useful square fallback if WebGL, model loading, or rendering fails.
- Retain accessible names through surrounding text and avoid duplicate screen
  reader announcements for decorative avatar images.

## Non-goals

- Changing account IDs, API payloads, public aliases, database records, or
  account privacy behavior.
- Changing the native Qt client's icon.
- Adding avatar editing, upload, animation, a user-selected background, or a
  Three.js scene visible to the user.
- Rendering every account avatar immediately when a large administrator result
  set is loaded.

## Proposed design

### Stable seed and Meshvatar selection

Use the existing `robohashId` as the stable source value. Convert it to a
Meshvatar digest with Web Crypto:

```text
SHA-256(UTF-8("4917:meshvatar:v1:" + robohashId))
```

The prefix versions this mapping and separates it from other uses of the same
identifier. Use `selectMeshvatar(digest)` with the package's default catalog.
Cache the digest and selection by seed for the lifetime of the page. A missing
seed uses the same deterministic local fallback treatment as a render failure;
it must not trigger a network request.

Do not change `robohashId` or rename API fields in this work. This keeps current
account records, public winner DTOs, stories, and browser state compatible. The
new versioned mapping will make the new artwork stable, but it will not match
the previous RoboHash image.

### Shared local thumbnail renderer

Create one shared avatar component and one lazy renderer service under
`web/browser/app/src`, used by both `views.jsx` and `admin-pages.jsx`. The
component accepts a seed, a size class, and normal image accessibility props.
It should display a square placeholder immediately, then replace it with the
rendered image when available.

The renderer service should:

1. Initialize the Three.js and `meshvatar/models` chunks only when an avatar is
   actually needed.
2. Use one shared WebGL renderer and a serialized render queue; do not create a
   WebGL context per `<img>` or per React component.
3. Render a canonical square thumbnail (initially 96 by 96 pixels) to a PNG
   `Blob`; the UI may scale that asset to each display size.
4. Cache in-flight and completed renders by mapping version, Meshvatar package
   version, digest, and render-style version. Bound the in-memory cache with an
   LRU limit and revoke evicted object URLs.
5. Dispose every avatar instance after rendering and dispose renderer resources
   when the service is torn down or the WebGL context is lost.
6. Queue only visible or near-visible avatars. Use browser lazy visibility
   observation for the leaderboard, winners, and admin scroll area. Do not
   eagerly render thousands of avatars.

Use a stable, lightweight HTML/CSS fallback generated from the digest if WebGL
is unavailable, context creation fails, or a model cannot load. The fallback
must remain square and deterministic; it should use a small geometric pattern
and palette derived from the digest rather than a broken image or a generic
`49` glyph. Rendering errors should not break the page or block access to the
associated account row.

### Rounded-square squircle treatment

Use a true 1:1 thumbnail frame for every avatar. Apply `aspect-ratio: 1 / 1`,
`object-fit: cover` (or equivalent camera framing), a consistent background,
and a generously rounded rectangle (for example `border-radius: 22%`, tuned
consistently across sizes). The result should read as a squircle: keep visible
straight-ish sides and corners; do not make any avatar circular or use a tiny
conventional corner radius. Scale the same canonical thumbnail to the existing
visual sizes, preserving current layout spacing where possible. Ensure the
subject remains centered and visible at the smallest 22–25 px winner-list size.

Apply the shared component to:

- Signed-in account trigger and contributor menu in `views.jsx`.
- Public leaderboard contributors.
- Contributors displayed alongside current and public winner programs.
- Administrator account search rows and audit actors in `admin-pages.jsx`.

Keep the 4917 brand mark, non-person status icons, and native application
branding unchanged.

### Privacy, storage, and compatibility

All digest calculation, selection, model loading, and rasterization happen in
the browser. Remove all RoboHash URL helpers, image URLs, and RoboHash-specific
referrer policies from these avatar surfaces. No remote avatar fetch is used.

Start with a bounded in-memory cache. Do not persist avatar images in
`localStorage`; it is small, synchronous, user-scoped in ways that do not fit
public contributors, and unnecessary for correctness. If repeat page loads
show a meaningful performance problem, a later change can add a versioned,
bounded IndexedDB cache with explicit eviction.

Preserve the current API contract and rendering when the account has no
`robohashId`: render the deterministic fallback. Handle Web Crypto absence
without throwing; the fallback should be derived from the identifier using a
documented deterministic non-cryptographic seed function, or use a stable
neutral square if there is no identifier.

## Implementation plan

1. Confirm the desired package release and inspect the packed npm artifact for
   selector, models, licenses, and generated model assets; add the pinned
   dependency and Three.js peer dependency only if absent.
2. Add unit tests for stable account-seed-to-digest mapping, deterministic
   selection, cache keys, and deterministic fallback rendering.
3. Implement the shared square avatar component and shared serialized WebGL
   thumbnail renderer with visible-item scheduling, bounded cache, and cleanup.
4. Replace each RoboHash image usage in the account menu, leaderboard, winner
   lists, administrator account rows, and audit history.
5. Replace circular and inconsistent avatar CSS with the common square frame;
   verify tiny sizes and mobile layouts.
6. Remove unused RoboHash URL helpers and verify there are no remaining
   `robohash.org` requests in web app code.
7. Add browser tests for rendered image dimensions, fallback behavior, no
   third-party avatar requests, account-menu and leaderboard rendering, and
   administrator scroll behavior with many result rows.
8. Run the web app unit/component tests, Playwright app tests, Storybook build,
   and production UI build. Capture desktop and mobile screenshots for review.

## Acceptance criteria

- All web app person avatars use Meshvatar-derived local thumbnails or the
  deterministic local fallback.
- Every avatar frame has square dimensions and the same corner treatment.
- A given account has the same selected Meshvatar across pages, browsers, and
  reloads; switching accounts displays that account's own seed-derived art.
- No browser request is sent to `robohash.org` or another avatar image host.
- A page with many account rows does not create a WebGL context for each avatar
  and renders visible rows without blocking scrolling or navigation.
- Missing account IDs, Web Crypto failure, WebGL failure, context loss, and
  model-load failure leave a usable avatar square and a usable page.
- The account trigger, leaderboard, winner lists, admin rows, and audit entries
  are covered by tests and visual checks at desktop and mobile widths.
- The package license notice and any Three.js peer-dependency requirements are
  respected by the shipped web bundle.

## References

- [Meshvatar on npm](https://www.npmjs.com/package/meshvatar)
- [Meshvatar package README](https://github.com/robertmassaioli/meshvatar/blob/main/packages/meshvatar/README.md)
- [Meshvatar API guide](https://github.com/robertmassaioli/meshvatar/blob/main/packages/meshvatar/API.md)
- [Meshvatar React icon canvas](https://github.com/robertmassaioli/meshvatar/blob/main/src/AvatarIconCanvas.tsx)
- [Meshvatar square preview gallery](https://github.com/robertmassaioli/meshvatar/blob/main/src/RandomAvatarGallery.tsx)

## Numbering note

The planning validator cannot currently return the next number because the
existing proposal set contains duplicate number `029` filenames. This document
uses `043`, immediately after the highest currently numbered proposal (`042`);
the pre-existing duplicate is not changed here.

**Created:** 2026-12-19
