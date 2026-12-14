export const RUN_CONFIGURATION_STORAGE_KEY = "p18-run-configuration-v1";

export function readSavedRunConfiguration(storage = globalThis.localStorage) {
  try {
    const value = JSON.parse(storage?.getItem(RUN_CONFIGURATION_STORAGE_KEY) ?? "null");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Save existing configuration fields without dropping a speed-test recommendation. */
export function saveRunConfiguration(value, storage = globalThis.localStorage) {
  try {
    const prior = readSavedRunConfiguration(storage);
    const saved = { ...value };
    if (["cpu", "gpu"].includes(prior?.recommendedBackend))
      saved.recommendedBackend = prior.recommendedBackend;
    storage?.setItem(RUN_CONFIGURATION_STORAGE_KEY, JSON.stringify(saved));
    return saved;
  } catch {
    // Private browsing can disable local storage; current in-memory settings
    // remain usable for the lifetime of the page.
    return null;
  }
}
