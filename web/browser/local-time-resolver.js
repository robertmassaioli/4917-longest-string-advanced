const MINUTE_MS = 60_000;
const SEARCH_RADIUS_MS = 36 * 60 * MINUTE_MS;

function utcEpochMs(year, month, day, hour = 0, minute = 0) {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, 0, 0);
  return date.getTime();
}

function parseFields(localDate, localTime) {
  if (typeof localDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(localDate))
    throw new TypeError("Date must use YYYY-MM-DD format");
  if (typeof localTime !== "string" || !/^\d{2}:\d{2}$/.test(localTime))
    throw new TypeError("Time must use 24-hour HH:MM format");
  const [year, month, day] = localDate.split("-").map(Number);
  const [hour, minute] = localTime.split(":").map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59)
    throw new RangeError("Date or time is outside its valid range");
  const naiveMs = utcEpochMs(year, month, day, hour, minute);
  const roundTrip = new Date(naiveMs);
  if (roundTrip.getUTCFullYear() !== year || roundTrip.getUTCMonth() + 1 !== month || roundTrip.getUTCDate() !== day)
    throw new RangeError("Date does not exist on the calendar");
  return { year, month, day, hour, minute, naiveMs };
}

function makeFormatter(timeZone) {
  if (typeof timeZone !== "string" || timeZone.trim() === "") throw new TypeError("Choose an IANA time zone");
  try {
    return new Intl.DateTimeFormat("en-GB-u-ca-gregory-nu-latn", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    throw new RangeError(`Unknown IANA time zone: ${timeZone}`);
  }
}

function partsAt(formatter, epochMs) {
  const parts = Object.fromEntries(formatter.formatToParts(new Date(epochMs))
    .filter(part => part.type !== "literal").map(part => [part.type, Number(part.value)]));
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute };
}

function offsetAt(formatter, epochMs) {
  const local = partsAt(formatter, epochMs);
  const displayedAsUtc = utcEpochMs(local.year, local.month, local.day, local.hour, local.minute);
  const minuteAlignedEpoch = Math.floor(epochMs / MINUTE_MS) * MINUTE_MS;
  return (displayedAsUtc - minuteAlignedEpoch) / MINUTE_MS;
}

export function formatUtcOffset(offsetMinutes) {
  const sign = offsetMinutes < 0 ? "−" : "+";
  const absolute = Math.abs(offsetMinutes);
  return `UTC${sign}${String(Math.floor(absolute / 60)).padStart(2, "0")}:${String(absolute % 60).padStart(2, "0")}`;
}

/** Resolve local wall-clock fields without silently choosing a side of a DST fold. */
export function findLocalTimeCandidates({ localDate, localTime, timeZone }) {
  const fields = parseFields(localDate, localTime);
  const formatter = makeFormatter(timeZone);
  const offsets = new Set();
  for (let sample = fields.naiveMs - SEARCH_RADIUS_MS; sample <= fields.naiveMs + SEARCH_RADIUS_MS; sample += 30 * MINUTE_MS)
    offsets.add(offsetAt(formatter, sample));

  const matches = [];
  for (const offsetMinutes of offsets) {
    const epochMs = fields.naiveMs - offsetMinutes * MINUTE_MS;
    const actual = partsAt(formatter, epochMs);
    if (actual.year === fields.year && actual.month === fields.month && actual.day === fields.day &&
        actual.hour === fields.hour && actual.minute === fields.minute) {
      matches.push({ epochMs, offsetMinutes, offset: formatUtcOffset(offsetMinutes) });
    }
  }
  return matches.sort((a, b) => a.epochMs - b.epochMs);
}

export function resolveLocalTime({ localDate, localTime, timeZone, selectedOffset }) {
  const candidates = findLocalTimeCandidates({ localDate, localTime, timeZone });
  if (candidates.length === 0) throw new RangeError("This local time does not exist because the clock moves forward; choose another time");
  if (candidates.length > 1 && selectedOffset === undefined)
    return { ambiguous: true, candidates };
  const chosen = candidates.length === 1 ? candidates[0]
    : candidates.find(candidate => candidate.offsetMinutes === Number(selectedOffset));
  if (!chosen) throw new RangeError("Choose one of the valid UTC offsets for this repeated local time");
  return { ambiguous: false, candidates, chosen, utc: new Date(chosen.epochMs).toISOString() };
}

export function resolveFutureLocalTime(input, nowEpochMs = Date.now()) {
  const resolved = resolveLocalTime(input);
  if (resolved.ambiguous) return resolved;
  if (!Number.isFinite(nowEpochMs) || resolved.chosen.epochMs <= nowEpochMs)
    throw new RangeError("Deadline must be in the future");
  return resolved;
}

export function parsePositiveElapsedMinutes(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value))
    throw new TypeError("Duration must be a positive whole number of minutes");
  const minutes = BigInt(value);
  const maximum = BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 60_000));
  if (minutes < 1n || minutes > maximum)
    throw new RangeError(`Duration must be between 1 and ${maximum} minutes`);
  return { minutes: Number(minutes), durationMs: Number(minutes * 60_000n) };
}
