import { ConvexError } from "convex/values"
import type { FunctionReturnType } from "convex/server"
import type { internal } from "./_generated/api"
import type { HoursRange } from "./hours"
import {
  fromDateInput,
  fromDateInputExclusiveEnd,
  toDateInput,
  zonedDateTimeParts,
} from "./timeZone"

// Turning rows into something worth reading: team-calendar dates rather than
// milliseconds, hours rather than durations.

/** Longest list a tool returns. Claude can narrow the question to see more. */
export const LIST_LIMIT = 100

export type Member = FunctionReturnType<typeof internal.mcp.team>["members"][number]

/** Clerk accounts can lack a name, and some people type their email as one. */
export function displayName(member: { firstName: string; lastName: string }): string {
  const name = `${member.firstName} ${member.lastName}`.trim()
  return name === "" || name.includes("@") ? "no name set" : name
}

export function hours(ms: number): number {
  return Math.round(ms / 36_000) / 100
}

/** A moment, in team time: "2027-01-09 18:05". */
export function at(ts: number): string {
  const { hour, minute } = zonedDateTimeParts(ts)
  return `${toDateInput(ts)} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`
}

function checkDate(said: string) {
  // Round-tripping catches dates that don't exist, like February 30, which
  // would otherwise roll into March without a word.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(said) || toDateInput(fromDateInput(said)) !== said) {
    throw new ConvexError(`"${said}" isn't a date. Use YYYY-MM-DD.`)
  }
}

/**
 * The range asked for, as query arguments. A start with no end means "since
 * then", so it runs through today rather than to the end of the saved range,
 * which may already be in the past.
 */
export function rangeFrom(
  { from, to }: { from?: string; to?: string },
  now = Date.now(),
): Partial<HoursRange> {
  if (from !== undefined) checkDate(from)
  if (to !== undefined) checkDate(to)
  const end = to ?? (from === undefined ? undefined : toDateInput(now))
  return {
    startAt: from === undefined ? undefined : fromDateInput(from),
    endAt: end === undefined ? undefined : fromDateInputExclusiveEnd(end),
  }
}

/** The stored end is exclusive, so the last day counted is 1 ms earlier. */
export function rangeLabel(range: HoursRange) {
  return {
    from: toDateInput(range.startAt),
    to: range.endAt === undefined ? "now" : toDateInput(range.endAt - 1),
  }
}

/** The first LIST_LIMIT, and an honest count of the rest. */
export function capped<T>(rows: T[]) {
  const items = rows.slice(0, LIST_LIMIT)
  return {
    showing:
      items.length < rows.length
        ? `${items.length} of ${rows.length} — narrow the question to see the rest`
        : `all ${rows.length}`,
    items,
  }
}

export function person({ name, type, grade }: Member) {
  return { name, type, grade: grade ?? undefined }
}

/** Everyone whose name has all the words said, or just the exact match. */
export function findByName(members: Member[], said: string): Member[] {
  const wanted = said.trim().toLowerCase()
  const exact = members.filter((m) => m.name.toLowerCase() === wanted)
  if (exact.length > 0) return exact
  const words = wanted.split(/\s+/)
  return members.filter((m) => words.every((word) => m.name.toLowerCase().includes(word)))
}

export function groupHours(members: Member[]) {
  const total = members.reduce((acc, m) => acc + m.completedMs, 0)
  return {
    people: members.length,
    hours: hours(total),
    averageHours: members.length === 0 ? 0 : hours(total / members.length),
  }
}
