const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function parseClock(value) {
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

export function isWithinLocalSchedule(date, schedule) {
  const start = parseClock(schedule?.startTime);
  const end = parseClock(schedule?.endTime);
  const weekdays = new Set(Array.isArray(schedule?.weekdays) ? schedule.weekdays : []);
  if (start === null || end === null || start === end || weekdays.size === 0) return false;
  let parts;
  try {
    parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: schedule.timeZone || undefined, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(date).filter(part => part.type !== "literal").map(part => [part.type, part.value]));
  } catch { return false; }
  const weekday = parts.weekday?.toLowerCase();
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  if (start < end) return weekdays.has(weekday) && minute >= start && minute < end;
  if (minute >= start) return weekdays.has(weekday);
  if (minute < end) return weekdays.has(WEEKDAYS[(WEEKDAYS.indexOf(weekday) + 6) % 7]);
  return false;
}
