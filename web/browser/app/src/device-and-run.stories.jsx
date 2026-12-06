import React from "react";
import { CapabilityNotice, DeviceCheckView, RunDashboardView } from "./views.jsx";

const meta = { title: "Volunteer experience/Device & run", parameters: { controls: { disable: true } } };
export default meta;

export const DeviceCheckRunning = { render: () => <DeviceCheckView state="checking" /> };
export const DeviceCheckResults = { render: () => <DeviceCheckView state="complete" result={{ cpu: { rate: 182_400 }, gpu: { rate: 2_450_000 } }} /> };
export const DeviceCheckWithoutWebGpu = { render: () => <DeviceCheckView state="complete" result={{ cpu: { rate: 182_400 }, gpu: { reason: "WebGPU is unavailable" } }} /> };
export const DeviceCheckFailed = { render: () => <DeviceCheckView state="error" error="The WASM CPU evaluator is unavailable." /> };
export const BrowserUnsupported = { render: () => <div style={{ padding: 32 }}><CapabilityNotice state="unsupported" /></div> };
export const RunIdle = { render: () => <RunDashboardView /> };
export const RunActive = { render: () => <RunDashboardView state="running" message="WebGPU is evaluating the assigned candidate unit." /> };
export const RunPaused = { render: () => <RunDashboardView state="paused" message="Paused by you. No additional candidates will be started." /> };
export const RunUploading = { render: () => <RunDashboardView state="uploading" message="Unit complete. Waiting for the server to acknowledge the result." uploadMessage="Upload pending · retrying safely" /> };
export const RunLeaseLost = { render: () => <RunDashboardView state="paused" message="This assignment could not be renewed. Its partial unit will not be submitted." /> };
export const RunCompleted = { render: () => <RunDashboardView state="completed" message="Your candidate allowance is complete. Create a new run when you are ready." /> };
