const CANDIDATES_IN_NINE_NIBBLES = 16 ** 9;

export function formatFullRangeEstimate(candidatesPerSecond) {
  if (!Number.isFinite(candidatesPerSecond) || candidatesPerSecond <= 0) return "Unavailable";

  let remainingSeconds = Math.ceil(CANDIDATES_IN_NINE_NIBBLES / candidatesPerSecond);
  const units = [["y", 31_536_000], ["d", 86_400], ["h", 3_600], ["m", 60], ["s", 1]];
  const parts = [];
  for (const [label, secondsPerUnit] of units) {
    const count = Math.floor(remainingSeconds / secondsPerUnit);
    if (count > 0) {
      parts.push(`${count}${label}`);
      remainingSeconds %= secondsPerUnit;
    }
    if (parts.length === 2) break;
  }
  return `~${parts.length ? parts.join(" ") : "<1s"}`;
}
