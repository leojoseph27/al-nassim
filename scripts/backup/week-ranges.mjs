// week-ranges.mjs — shared Monday-start month week ranges (pure calendar
// logic, no I/O). Used by the Admin Recovery Points Week dropdown and its
// verification tests.
//
//   - Week 1 starts on the 1st of the month, even if that day is not Monday.
//   - Subsequent weeks start on Monday.
//   - Each week ends on Sunday, or on the last day of the month if the month
//     ends earlier (partial first/last weeks included, never crossing months).
//   - All dates are pure calendar dates built at UTC noon (no TZ drift);
//     callers render them in Asia/Kuwait as needed (fixed UTC+03).
export const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
export const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function monthWeekRanges(year, month1) {
  const lastDay = new Date(Date.UTC(year, month1, 0)).getUTCDate();
  const fmtDay = (d) => `${WEEKDAYS_LONG[(d.getUTCDay() + 6) % 7]}, ${d.getUTCDate()} ${MONTHS_SHORT[d.getUTCMonth()]}`;
  const out = [];
  let startDay = 1;
  let n = 1;
  while (startDay <= lastDay) {
    const startDate = new Date(Date.UTC(year, month1 - 1, startDay, 12));
    const startDow = (startDate.getUTCDay() + 6) % 7; // 0 = Monday
    const endDay = Math.min(startDay + (6 - startDow), lastDay); // upcoming Sunday, clamped to month end
    const endDate = new Date(Date.UTC(year, month1 - 1, endDay, 12));
    const start = `${year}-${String(month1).padStart(2, "0")}-${String(startDay).padStart(2, "0")}`;
    const end = `${year}-${String(month1).padStart(2, "0")}-${String(endDay).padStart(2, "0")}`;
    out.push({ n, start, end, startLabel: fmtDay(startDate), endLabel: fmtDay(endDate) });
    startDay = endDay + 1;
    n++;
  }
  void fmtDay;
  return out;
}

export function ordinal(n) {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

export function weekOptionLabel(range) {
  return `${ordinal(range.n)} Week — ${range.startLabel} – ${range.endLabel}`;
}
