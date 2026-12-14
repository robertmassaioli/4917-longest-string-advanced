import { domainSize } from "./candidate-range.js";
import { resolveFutureLocalTime } from "./local-time-resolver.js";
import { parsePositiveWholeNumber } from "./solve-config.js";

export const FIXED_CANDIDATE_RANGE_SIZE = 68_719_476_736n;

export function buildRunConfiguration({ campaign, values, nowEpochMs = Date.now(), nowMonoMs = 0,
  localTimeZone = "UTC" }) {
  if (!campaign || typeof campaign.campaignId !== "string" || !Number.isInteger(campaign.length) || campaign.length < 1 || campaign.length > 16)
    throw new RangeError("Choose a campaign enabled by this server");
  const mode = values?.mode;
  const rangeSize = 1n << (4n * BigInt(Math.min(9, campaign.length)));
  const maximumRanges = domainSize(campaign.length) / rangeSize;
  const execution = { campaignId: campaign.campaignId, length: campaign.length,
    backend: values.backend, cpuWorkers: values.cpuWorkers, intensity: values.intensity };
  const asCount = (value, name) => parsePositiveWholeNumber(value, maximumRanges, name).toString();
  const unitSize = FIXED_CANDIDATE_RANGE_SIZE.toString();

  if (mode === "count") return { ...execution, mode,
    allowance: asCount(values.count, "Candidate range count"), unitSize };

  const allowance = asCount(values.allowance, "Candidate range allowance");
  if (mode === "schedule") {
    const schedule = { weekdays: Array.isArray(values.scheduleWeekdays) ? values.scheduleWeekdays : [],
      startTime: values.scheduleStart, endTime: values.scheduleEnd,
      timeZone: values.scheduleTimeZone || localTimeZone || "UTC" };
    if (!schedule.weekdays.length) throw new RangeError("Select at least one day for the schedule");
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.startTime) ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.endTime) || schedule.startTime === schedule.endTime)
      throw new RangeError("Choose different valid start and end times for the schedule");
    return { ...execution, mode, allowance, unitSize, schedule };
  }
  if (mode === "duration") {
    const unitMs = { minutes: 60_000, hours: 3_600_000, days: 86_400_000, weeks: 604_800_000 }[values.durationUnit];
    if (!unitMs) throw new RangeError("Choose a valid duration unit");
    const durationValue = parsePositiveWholeNumber(values.durationValue,
      Math.floor(Number.MAX_SAFE_INTEGER / unitMs), "Duration");
    const durationMs = Number(durationValue) * unitMs;
    return { ...execution, mode, allowance, unitSize, durationMs, durationValue: durationValue.toString(),
      durationUnit: values.durationUnit, clientDeadlineAt: new Date(nowEpochMs + durationMs).toISOString(),
      localDeadlineMono: nowMonoMs + durationMs };
  }
  if (mode === "deadline") {
    const resolved = resolveFutureLocalTime({ localDate: values.deadlineDate, localTime: values.deadlineTime,
      timeZone: String(values.deadlineTimeZone ?? "").trim(),
      ...(values.deadlineOffset ? { selectedOffset: values.deadlineOffset } : {}) }, nowEpochMs);
    if (resolved.ambiguous) throw new RangeError("Choose an explicit UTC offset for the repeated local time");
    if (!resolved.utc) throw new RangeError("Choose one of the valid UTC offsets");
    const remaining = resolved.chosen.epochMs - nowEpochMs;
    return { ...execution, mode, allowance, unitSize, deadlineAt: resolved.utc, expiresAt: resolved.utc,
      clientDeadlineAt: resolved.utc, deadlineLocalDate: values.deadlineDate, deadlineLocalTime: values.deadlineTime,
      deadlineTimeZone: String(values.deadlineTimeZone).trim(), deadlineOffsetMinutes: resolved.chosen.offsetMinutes,
      localDeadlineMono: nowMonoMs + remaining };
  }
  if (mode === "manual") return { ...execution, mode, allowance, unitSize };
  throw new RangeError("Choose a supported run mode");
}
