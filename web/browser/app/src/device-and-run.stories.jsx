import React from "react";
import { CapabilityNotice, DeviceCheckView, RunDashboardView } from "./views.jsx";
import { encodeErrorDiagnostic } from "./controllers/error-diagnostic.js";

const meta = { title: "Volunteer experience/Device & run", parameters: { controls: { disable: true } } };
export default meta;

export const DeviceCheckRunning = { render: () => <DeviceCheckView state="checking" /> };
export const DeviceCheckResults = { render: () => <DeviceCheckView state="complete" result={{ cpu: { available: true }, gpu: { available: true } }} /> };
export const DeviceCheckWithoutWebGpu = { render: () => <DeviceCheckView state="complete" result={{ cpu: { available: true }, gpu: { available: false, reason: "WebGPU is unavailable" } }} /> };
const insecureContextDiagnostic = encodeErrorDiagnostic(new Error("This page is using an insecure HTTP connection. WebGPU requires HTTPS."), { code: "INSECURE_CONTEXT" });
export const DeviceCheckInsecureOrigin = { render: () => <DeviceCheckView state="complete" result={{ cpu: { available: true }, gpu: { available: false,
  reason: "This page is using an insecure HTTP connection. WebGPU requires HTTPS; open the HTTPS link to test GPU acceleration.",
  diagnostic: insecureContextDiagnostic,
} }} /> };
const cpuHistory = Array.from({ length: 7 }, (_, index) => ({ elapsedSeconds: index * 5, candidatesPerSecond: 1_100_000 + Math.sin(index) * 90_000 }));
const gpuHistory = Array.from({ length: 6 }, (_, index) => ({ elapsedSeconds: index * 5, candidatesPerSecond: 850_000 + Math.sin(index * 1.3) * 150_000 }));
export const SpeedTestRunning = { render: () => <DeviceCheckView speedTest={{ state: "running", progress: { backend: "cpu-multicore", workerCount: 4, measuredSeconds: 28, rate: 1_240_000 }, histories: { cpu: cpuHistory, "cpu-multicore": gpuHistory, webgpu: gpuHistory } }} /> };
export const SpeedTestResults = { render: () => <DeviceCheckView speedTest={{ state: "complete", result: {
  cpu: { rate: 1_240_000, elapsedSeconds: 30, history: cpuHistory },
  cpuMulticore: { rate: 2_340_000, elapsedSeconds: 30, history: gpuHistory }, cpuWorkers: 4,
  gpu: { rate: 900_000, elapsedSeconds: 30, history: gpuHistory }, recommendedBackend: "cpu", fastestCpuBackend: "cpu-multicore", length: 16,
} }} /> };
const diagnosticHex = encodeErrorDiagnostic(new Error("Worker script failed to load"), { code: "EVALUATOR_START" });
export const DeviceCheckFailed = { render: () => <DeviceCheckView state="error" error="The CPU evaluator worker could not start." diagnostic={diagnosticHex} /> };
export const BrowserUnsupported = { render: () => <div style={{ padding: 32 }}><CapabilityNotice state="unsupported" error="The CPU worker failed during its startup check." diagnostic={diagnosticHex} /></div> };
export const RunIdle = { render: () => <RunDashboardView /> };
export const RunActive = { render: () => <RunDashboardView state="running" message="WebGPU is evaluating the assigned candidate unit." /> };
export const RunPaused = { render: () => <RunDashboardView state="paused" message="Paused by you. No additional candidates will be started." /> };
export const RunUploading = { render: () => <RunDashboardView state="uploading" message="Unit complete. Waiting for the server to acknowledge the result." uploadMessage="Upload pending · retrying safely" /> };
export const RunLeaseLost = { render: () => <RunDashboardView state="paused" message="This assignment could not be renewed. Its partial unit will not be submitted." /> };
export const RunCompleted = { render: () => <RunDashboardView state="completed" message="Your candidate allowance is complete. Create a new run when you are ready." /> };
