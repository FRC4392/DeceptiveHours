import {
  TEAM_TIME_ZONE,
  instantInTeamZone,
  parseDateInput,
  zonedDateTimeParts,
} from "@convex/timeZone"

export { fromDateInput, fromDateInputExclusiveEnd, toDateInput } from "@convex/timeZone"

// Clamped at zero: a negative duration (a clock-skewed device, or a legacy
// future-dated session written before the server rejected them) would otherwise
// render as "-1:-1:-5" rather than a time.
export function formatDuration(ms: number): string {
  const total = Math.max(0, ms)
  const h = Math.floor(total / 3_600_000)
  const m = Math.floor((total % 3_600_000) / 60_000)
  const s = Math.floor((total % 60_000) / 1_000)
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
}

export function formatTotalHours(ms: number): string {
  return (ms / 3_600_000).toFixed(1)
}

// Every date in the app is a team-calendar date, so all of these render and
// parse in TEAM_TIME_ZONE rather than the viewer's. For a mentor in the team's
// own zone this is identical to the previous browser-local behaviour; for
// anyone else it stops the displayed day drifting from the day the backend
// counted the session under.
export function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    timeZone: TEAM_TIME_ZONE,
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })
}

export function formatDate(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, {
    timeZone: TEAM_TIME_ZONE,
    month: "short",
    day: "numeric",
    year: "numeric",
  })
}

const pad = (n: number) => String(n).padStart(2, "0")

export function toDatetimeLocal(ts: number): string {
  const { year, month, day, hour, minute } = zonedDateTimeParts(ts)
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}`
}

export function fromDatetimeLocal(s: string): number {
  const [date, time] = s.split("T")
  const { year, month, day } = parseDateInput(date)
  const [hour, minute] = (time ?? "00:00").split(":").map(Number)
  return instantInTeamZone(year, month, day, hour, minute)
}
