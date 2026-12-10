import type { ApplicationPort } from "./application-port.ts";

/** Minimal application surface for guest sessions and inert run creation/read. */
export type GuestRunPort = Pick<ApplicationPort,
  "createGuestSession" | "guestForTokenHash" | "createRun" | "getRun">;
