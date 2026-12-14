function redactSecrets(value, key = "") {
  if (/^(?:access[_-]?token|refresh[_-]?token|token|secret|password|authorization|cookie|magic[_-]?link)$/i.test(key)) {
    return "[redacted]";
  }
  if (Array.isArray(value)) return value.map(item => redactSecrets(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) =>
      [childKey, redactSecrets(childValue, childKey)]));
  }
  if (typeof value === "string") {
    return value.replace(/([?&](?:access[_-]?token|refresh[_-]?token|token|secret)=)[^&#]*/gi, "$1[redacted]");
  }
  return value;
}

export async function parseJsonApiResponse(response, { url, method = "GET", fallback = null } = {}) {
  let payload = null;
  if (response.status !== 204) {
    try { payload = await response.json(); }
    catch { payload = fallback; }
  }

  logApiResponse({ method, url: url ?? response.url, status: response.status, ok: response.ok, payload });
  return payload;
}

export function logApiResponse({ method, url, status, ok, payload }) {
  if (!import.meta.env?.DEV || typeof console === "undefined") return;
  console.log("[API response]", {
    method: String(method ?? "GET").toUpperCase(),
    url,
    status,
    ok,
    payload: redactSecrets(payload),
  });
}
