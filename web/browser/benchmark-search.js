import { spawn } from "node:child_process";
import { chromium } from "@playwright/test";

const backendArgument = process.argv.find((argument) => argument.startsWith("--backend="));
const backend = backendArgument?.split("=", 2)[1] ?? "cpu";
if (!["cpu", "webgpu"].includes(backend)) throw new RangeError("backend must be cpu or webgpu");
const lengths = process.argv.slice(2).filter((argument) => !argument.startsWith("--")).map(Number);
const selectedLengths = lengths.length ? lengths : [1, 2, 3, 4, 5, 6];
if (selectedLengths.some((length) => !Number.isInteger(length) || length < 1 || length > (backend === "webgpu" ? 8 : 6))) {
  throw new RangeError(`lengths must be integers from 1 through ${backend === "webgpu" ? 8 : 6} for the selected backend`);
}

const server = spawn("python3", ["-m", "http.server", "8137", "--bind", "127.0.0.1"], {
  cwd: new URL(".", import.meta.url),
  stdio: "ignore",
});
let browser;
try {
  browser = await chromium.launch({ headless: true,
    args: backend === "webgpu" ? ["--enable-unsafe-webgpu", "--use-angle=metal"] : [] });
  const page = await browser.newPage();
  let ready = false;
  for (let attempt = 0; attempt < 40 && !ready; ++attempt) {
    try {
      await page.goto("http://127.0.0.1:8137/index.html", { waitUntil: "domcontentloaded", timeout: 1000 });
      ready = true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  if (!ready) throw new Error("local browser test server did not start");
  for (const length of selectedLengths) {
    const repeats = backend === "webgpu" ? 1 : length <= 2 ? 50 : length === 3 ? 20 : length === 4 ? 3 : 1;
    let totalSeconds = 0;
    let result;
    for (let repeat = 0; repeat < repeats; ++repeat) {
      await page.locator("#search-length").selectOption(String(length));
      await page.locator("#search-backend").selectOption(backend);
      await page.locator("#search").click();
      let previousProgress = "";
      for (;;) {
        const output = await page.locator("#search-output").textContent();
        if (output.includes('"schema": "4917-browser-search-v1"')) {
          result = JSON.parse(output);
          break;
        }
        if (output.startsWith("Error:")) throw new Error(output);
        if (output.startsWith("Searched") && output !== previousProgress) {
          console.error(output);
          previousProgress = output;
        }
        await page.waitForTimeout(1000);
      }
      totalSeconds += result.elapsedSeconds;
    }
    result.benchmarkRepeats = repeats;
    result.elapsedSeconds = Number(totalSeconds.toFixed(6));
    result.candidateIdsPerSecond = totalSeconds > 0
      ? Math.round(result.candidateIdsVisited * repeats / totalSeconds)
      : null;
    result.candidateEvaluationsPerSecond = totalSeconds > 0
      ? Math.round(result.candidateIdsEvaluated * repeats / totalSeconds)
      : null;
    console.log(JSON.stringify(result));
  }
} finally {
  await browser?.close();
  server.kill("SIGTERM");
}
