const STREAM_MAGIC = [0x50, 0x31, 0x38, 0x45]; // P18E
const STREAM_VERSION = 1;

function short(value, limit) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, limit) : "";
}

function browserCapabilities() {
  return {
    w: typeof Worker === "function" ? 1 : 0,
    a: typeof WebAssembly === "object" ? 1 : 0,
    s: typeof isSecureContext === "boolean" && isSecureContext ? 1 : 0,
    i: typeof crossOriginIsolated === "boolean" && crossOriginIsolated ? 1 : 0,
    g: typeof navigator !== "undefined" && !!navigator.gpu ? 1 : 0,
  };
}

/** Encodes a small, privacy-conscious P18E v1 record as a continuous uppercase hex stream. */
export function encodeErrorDiagnostic(error, { code = "DEVICE_CHECK", detail = null } = {}) {
  const payload = {
    c: short(code, 24),
    t: Math.floor(Date.now() / 1000),
    f: browserCapabilities(),
    u: typeof navigator === "undefined" ? "" : short(navigator.userAgent, 112),
    n: short(error?.name || "Error", 32),
    m: short(error?.message || String(error || "Unknown error"), 180),
  };
  if (detail && typeof detail === "object") {
    payload.w = {
      m: short(detail.message, 140),
      f: short(detail.file, 90),
      l: Number.isInteger(detail.line) ? detail.line : 0,
      x: Number.isInteger(detail.column) ? detail.column : 0,
    };
  }
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const bytes = [...STREAM_MAGIC, STREAM_VERSION, (body.length >>> 8) & 0xff, body.length & 0xff, ...body];
  return bytes.map(byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
}

export async function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch { /* Continue with the selection-based fallback used by HTTP LAN pages. */ }
  }
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.opacity = "0";
  document.body.append(field);
  field.select();
  field.setSelectionRange(0, field.value.length);
  let copied = false;
  try { copied = document.execCommand("copy"); } catch { copied = false; }
  field.remove();
  return copied;
}
