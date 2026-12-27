// New York market clock + formatting helpers shared by the engine and the worker.

const FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23"});

/** New York wall-clock parts: date "YYYY-MM-DD", minutes since midnight, weekday. */
export function nyParts(d) {
  const p = Object.fromEntries(FMT.formatToParts(d).map((x) => [x.type, x.value]));
  const mins = Number(p.hour) * 60 + Number(p.minute);
  return {date: `${p.year}-${p.month}-${p.day}`, mins, weekday: p.weekday,
          hhmm: `${p.hour}:${p.minute}`, weekend: p.weekday === "Sat" || p.weekday === "Sun"};
}

export const hm = (s) => { const [h, m] = String(s).split(":").map(Number); return h * 60 + m; };
export const OPEN = hm("09:30"), CLOSE = hm("16:00");

export function marketOpen(d) {
  const p = nyParts(d);
  return !p.weekend && p.mins >= OPEN && p.mins < CLOSE;
}

/** Calendar date arithmetic on "YYYY-MM-DD" strings (UTC-safe). */
export function addDays(date, n) {
  const t = new Date(date + "T12:00:00Z");
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

export const money = (v) => "$" + Number(v).toLocaleString("en-US", {minimumFractionDigits: 2, maximumFractionDigits: 2});
export const pct = (v) => `${v >= 0 ? "up" : "down"} ${Math.abs(v).toFixed(1)}%`;
export const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
export const r4 = (v) => (v == null ? null : Math.round(v * 10000) / 10000);
