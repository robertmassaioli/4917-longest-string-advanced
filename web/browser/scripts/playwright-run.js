import { spawn } from "node:child_process";
import { reservePort } from "./port-reservation.js";

if (process.argv.slice(2).includes("--project=live-local")
  && !process.env.P18_E2E_BASE_URL && !process.env.P18_PUBLIC_ORIGIN) {
  console.error("Set P18_E2E_BASE_URL to the running local service origin before starting the seeded live-service journey.");
  process.exit(1);
}

const reservations = [];
let child;
let cleanedUp = false;
function releaseReservations() {
  if (cleanedUp) return;
  cleanedUp = true;
  for (const reservation of reservations.splice(0)) reservation.release();
}

process.once("exit", releaseReservations);

try {
  const onReserve = reservation => reservations.push(reservation);
  const appReservation = await reservePort("P18_APP_TEST_PORT", 4173, { onReserve });
  const serviceReservation = await reservePort("P18_TEST_PORT", 8000, { onReserve });
  const env = {
    ...process.env,
    P18_APP_TEST_PORT: String(appReservation.port),
    P18_TEST_PORT: String(serviceReservation.port),
    P18_API_TARGET: process.env.P18_API_TARGET ?? `http://127.0.0.1:${serviceReservation.port}`,
  };

  console.log(`Playwright app preview: http://127.0.0.1:${env.P18_APP_TEST_PORT}`);
  console.log(`Playwright local service: http://127.0.0.1:${env.P18_TEST_PORT}`);
  child = spawn("playwright", ["test", "--config", "playwright.unified.config.js", ...process.argv.slice(2)], {
    stdio: "inherit",
    shell: process.platform === "win32",
    env,
  });

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      if (child && !child.killed) child.kill(signal);
      else releaseReservations();
    });
  }
  child.once("error", error => {
    console.error(error);
    releaseReservations();
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    releaseReservations();
    process.exitCode = code ?? (signal ? 1 : 0);
  });
} catch (error) {
  releaseReservations();
  throw error;
}
