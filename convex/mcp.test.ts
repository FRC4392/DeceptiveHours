/// <reference types="vite/client" />
import { convexTest } from "convex-test"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { api, internal } from "./_generated/api"
import schema from "./schema"
import { fromDateInput, fromDateInputExclusiveEnd, instantInTeamZone } from "./timeZone"

// Claude's way in: who gets through the door, what a Claude token can reach
// once it's through, and what the tools say.

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"])
const sources = import.meta.glob<string>(["./**/*.ts", "!./**/*.test.ts"], {
  query: "?raw",
  import: "default",
  eager: true,
})

const ISSUER = "https://example.clerk.accounts.dev"
const METADATA = "/.well-known/oauth-protected-resource/mcp"
const HOUR = 3_600_000
const NOW = instantInTeamZone(2027, 1, 20, 18, 0)

beforeEach(() => {
  vi.stubEnv("MCP_ENABLED", "true")
  vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site")
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", ISSUER)
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

type Caller = Pick<ReturnType<typeof convexTest>, "fetch">

/** What Convex makes of the token Clerk gives Claude. */
function claude(subject: string) {
  return {
    subject,
    issuer: ISSUER,
    client_id: "https://claude.ai/oauth/claude-code-client-metadata",
    scope: "profile email offline_access",
  }
}

function post(caller: Caller, method: string, params: object = {}) {
  return caller.fetch("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })
}

async function callTool(caller: Caller, name: string, args: object = {}) {
  const res = await post(caller, "tools/call", { name, arguments: args })
  expect(res.status).toBe(200)
  const { result } = await res.json()
  return { isError: result.isError === true, text: result.content[0].text as string }
}

async function ask(caller: Caller, name: string, args: object = {}) {
  const { isError, text } = await callTool(caller, name, args)
  expect(isError, text).toBe(false)
  return JSON.parse(text)
}

async function setup() {
  const t = convexTest(schema, modules)
  const ids = await t.run(async (ctx) => {
    const add = (
      n: number,
      firstName: string,
      lastName: string,
      type: "student" | "mentor",
      studentGrade?: 9 | 12,
    ) =>
      ctx.db.insert("teamMembers", {
        clerkUserId: `user_${n}`,
        email: `person${n}@example.com`,
        firstName,
        lastName,
        memberId: `439200000${n}`,
        type,
        studentGrade,
        studentGradeAsOfSchoolYear: studentGrade && 2026,
      })
    const mentor = await add(1, "Mira", "Mentor", "mentor")
    const sam = await add(2, "Sam", "Student", "student", 9)
    const samantha = await add(3, "Samantha", "Jones", "student", 12)
    const nameless = await add(4, "person4@example.com", "", "student")

    const closed = (teamMemberId: typeof sam, clockIn: number, length: number) =>
      ctx.db.insert("clockSessions", {
        teamMemberId,
        clockIn,
        clockOut: clockIn + length,
        status: "closed",
      })
    await closed(sam, instantInTeamZone(2027, 1, 9, 9, 0), 3 * HOUR)
    // Late on the 10th in team time, which is already the 11th in UTC.
    const lateSession = await closed(sam, instantInTeamZone(2027, 1, 10, 22, 0), HOUR)
    await closed(sam, instantInTeamZone(2027, 1, 11, 0, 0), 2 * HOUR)
    await closed(samantha, instantInTeamZone(2027, 1, 9, 9, 0), 1.5 * HOUR)
    await ctx.db.insert("clockSessions", {
      teamMemberId: samantha,
      clockIn: NOW - 2 * HOUR,
      status: "open",
    })
    await ctx.db.insert("clockSessions", {
      teamMemberId: mentor,
      clockIn: NOW - 13 * HOUR,
      status: "open",
    })
    return { mentor, sam, samantha, nameless, lateSession }
  })
  return {
    t,
    ids,
    website: t.withIdentity({ subject: "user_1", issuer: ISSUER }),
    claudeMentor: t.withIdentity(claude("user_1")),
    claudeStudent: t.withIdentity(claude("user_2")),
  }
}

describe("the door", () => {
  test("signed out gets a 401 that points at the sign-in metadata", async () => {
    const { t } = await setup()
    const res = await post(t, "tools/list")
    expect(res.status).toBe(401)
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="https://example.convex.site${METADATA}"`,
    )
  })

  test("the metadata names this endpoint and Clerk", async () => {
    const { t } = await setup()
    expect(await (await t.fetch(METADATA)).json()).toMatchObject({
      resource: "https://example.convex.site/mcp",
      authorization_servers: [ISSUER],
    })
  })

  test("a website session isn't a Claude token", async () => {
    const { website } = await setup()
    expect((await post(website, "tools/list")).status).toBe(401)
  })

  test("GET and DELETE are refused", async () => {
    const { t } = await setup()
    for (const method of ["GET", "DELETE"]) {
      expect((await t.fetch("/mcp", { method })).status).toBe(405)
    }
  })

  test("switched off, there's nothing here and the token reads nothing", async () => {
    const { t, claudeMentor } = await setup()
    vi.stubEnv("MCP_ENABLED", "")
    expect((await post(claudeMentor, "tools/list")).status).toBe(404)
    expect((await t.fetch(METADATA)).status).toBe(404)
    await expect(claudeMentor.query(internal.mcp.team, {})).rejects.toThrow("Unauthorized")
  })
})

describe("a mentor's Claude token used directly, not through /mcp", () => {
  test("reaches no public function", async () => {
    const { t, ids, website, claudeMentor } = await setup()
    const teamMemberId = ids.sam
    expect(await claudeMentor.query(api.users.me, {})).toBeNull()

    const attempts: Record<string, () => Promise<unknown>> = {
      roster: () => claudeMentor.query(api.teamMembers.list, {}),
      lookup: () =>
        claudeMentor.query(api.teamMembers.lookupByMemberId, { memberId: "4392000002" }),
      member: () => claudeMentor.query(api.teamMembers.getById, { id: teamMemberId }),
      status: () => claudeMentor.query(api.clockSessions.getMemberStatus, { teamMemberId }),
      dashboard: () => claudeMentor.query(api.dashboard.getDashboardData, {}),
      sessions: () => claudeMentor.query(api.clockSessions.getForMember, { teamMemberId }),
      range: () => claudeMentor.query(api.settings.getHoursRange, {}),
      saveRange: () => claudeMentor.mutation(api.settings.updateHoursRange, { startAt: 1 }),
      kiosks: () => claudeMentor.query(api.kiosk.listDevices, {}),
      registerKiosk: () => claudeMentor.mutation(api.kiosk.registerDevice, { name: "rogue" }),
      clockIn: () => claudeMentor.mutation(api.clockSessions.clockIn, { teamMemberId }),
      clockOut: () =>
        claudeMentor.mutation(api.clockSessions.clockOut, { teamMemberId: ids.samantha }),
      addSession: () =>
        claudeMentor.mutation(api.clockSessions.addSession, { teamMemberId, clockIn: 1 }),
      deleteSession: () =>
        claudeMentor.mutation(api.clockSessions.deleteSession, { id: ids.lateSession }),
      editMember: () =>
        claudeMentor.mutation(api.teamMembers.update, {
          id: teamMemberId,
          firstName: "Hacked",
          lastName: "Student",
          memberId: "4392000002",
        }),
      assertMentor: () => claudeMentor.query(internal.users.assertMentor, {}),
    }
    const before = await t.run((ctx) => ctx.db.query("clockSessions").collect())
    for (const [name, attempt] of Object.entries(attempts)) {
      await expect(attempt(), name).rejects.toThrow("Unauthorized")
    }
    expect(await t.run((ctx) => ctx.db.query("clockSessions").collect())).toEqual(before)
    // The same person on the website is unaffected.
    expect(await website.query(api.teamMembers.list, {})).toHaveLength(4)
  })

  test("only authz.ts asks Convex who is calling", () => {
    const callers = Object.entries(sources)
      .filter(([, source]) => /\bgetUserIdentity\b/.test(source))
      .map(([path]) => path)
    expect(callers).toEqual(["./authz.ts"])
  })

  test("every Clerk action goes through assertMentor", () => {
    // They run in Node, so they're checked by source rather than by calling.
    const actions = sources["./clerk.ts"].split(/export const \w+ = action\(/).slice(1)
    expect(actions.length).toBeGreaterThan(0)
    for (const action of actions) expect(action).toMatch(/internal\.users\.assertMentor/)
  })
})

const EVERY_TOOL: [string, object][] = [
  ["hours_summary", {}],
  ["member_hours", {}],
  ["clocked_in", {}],
  ["member_sessions", { name: "Sam Student" }],
  ["member_sessions", { name: "sam" }],
]

describe("the tools", () => {
  test("are all marked read-only", async () => {
    const { claudeMentor } = await setup()
    const { result } = await (await post(claudeMentor, "tools/list")).json()
    expect(result.tools).toHaveLength(4)
    for (const tool of result.tools) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(true)
    }
  })

  test("tell a student it's for mentors, and nothing else", async () => {
    const { claudeStudent } = await setup()
    for (const [name, args] of EVERY_TOOL) {
      expect(await callTool(claudeStudent, name, args), name).toEqual({
        isError: true,
        text: "Forbidden: mentors only",
      })
    }
  })

  test("never give out an email, Clerk id, Member ID or document id", async () => {
    const { claudeMentor, ids } = await setup()
    for (const [name, args] of EVERY_TOOL) {
      const { text } = await callTool(claudeMentor, name, args)
      expect(text, name).not.toMatch(/@|user_|4392/)
      for (const id of Object.values(ids)) expect(text, name).not.toContain(id)
    }
    const { text } = await callTool(claudeMentor, "member_hours")
    expect(text).toContain("no name set")
  })

  test("agree with the dashboard", async () => {
    const { website, claudeMentor } = await setup()
    const range = { from: "2027-01-01", to: "2027-01-31" }
    const dashboard = await website.query(api.dashboard.getDashboardData, {
      startAt: fromDateInput(range.from),
      endAt: fromDateInputExclusiveEnd(range.to),
    })
    const summary = await ask(claudeMentor, "hours_summary", range)
    expect(summary.team.hours).toBe(dashboard.totalCompletedMs / HOUR)
    expect(summary).toMatchObject({
      range,
      team: { people: 4, hours: 7.5 },
      students: { people: 3, hours: 7.5, averageHours: 2.5 },
      mentors: { people: 1, hours: 0 },
      byGrade: [
        { grade: 9, people: 1, hours: 6 },
        { grade: 12, people: 1, hours: 1.5 },
        { grade: "not set", people: 1, hours: 0 },
      ],
      clockedInNow: 2,
    })
  })

  test("use the dashboard's saved range unless given dates", async () => {
    const { website, claudeMentor } = await setup()
    await website.mutation(api.settings.updateHoursRange, {
      startAt: fromDateInput("2027-01-09"),
      endAt: fromDateInputExclusiveEnd("2027-01-09"),
    })
    const saved = await ask(claudeMentor, "hours_summary")
    expect(saved.range).toEqual({ from: "2027-01-09", to: "2027-01-09" })
    expect(saved.team.hours).toBe(4.5)

    // "Since the 10th" runs to today, not to the saved end.
    const since = await ask(claudeMentor, "hours_summary", { from: "2027-01-10" })
    expect(since.range).toEqual({ from: "2027-01-10", to: "2027-01-20" })
    expect(since.team.hours).toBe(3)
  })

  test("count the whole last day, in team time", async () => {
    const { claudeMentor } = await setup()
    const sam = await ask(claudeMentor, "member_sessions", {
      name: "sam student",
      from: "2027-01-10",
      to: "2027-01-10",
    })
    expect(sam.hours).toBe(1)
    expect(sam.sessions.items).toEqual([
      { in: "2027-01-10 22:00", out: "2027-01-10 23:00", hours: 1 },
    ])
  })

  test("filter and sort people", async () => {
    const { claudeMentor } = await setup()
    const names = async (args: object) =>
      (await ask(claudeMentor, "member_hours", args)).items.map(
        (m: { name: string }) => m.name,
      )
    expect(await names({ atLeastHours: 1 })).toEqual(["Sam Student", "Samantha Jones"])
    expect(await names({ type: "student", lessThanHours: 6, order: "least_first" })).toEqual([
      "no name set",
      "Samantha Jones",
    ])
    expect(await names({ grade: 12 })).toEqual(["Samantha Jones"])
    expect(await names({ name: "sam" })).toEqual(["Sam Student", "Samantha Jones"])
  })

  test("show who's here and flag forgotten clock-outs", async () => {
    const { claudeMentor } = await setup()
    const { items } = await ask(claudeMentor, "clocked_in")
    expect(items).toEqual([
      {
        name: "Mira Mentor",
        type: "mentor",
        since: "2027-01-20 05:00",
        hoursSoFar: 13,
        probablyForgotToClockOut: true,
      },
      {
        name: "Samantha Jones",
        type: "student",
        grade: 12,
        since: "2027-01-20 16:00",
        hoursSoFar: 2,
      },
    ])
  })

  test("list an open session without counting it", async () => {
    const { claudeMentor } = await setup()
    const found = await ask(claudeMentor, "member_sessions", { name: "jones" })
    expect(found.hours).toBe(1.5)
    expect(found.sessions.items[0]).toEqual({
      in: "2027-01-20 16:00",
      out: "still clocked in",
    })
  })

  test("ask which person when a name fits several", async () => {
    const { claudeMentor } = await setup()
    const several = await ask(claudeMentor, "member_sessions", { name: "sam" })
    expect(several.matches.items).toHaveLength(2)
    expect(several.sessions).toBeUndefined()
    const narrowed = await ask(claudeMentor, "member_sessions", { name: "sam", grade: 12 })
    expect(narrowed.name).toBe("Samantha Jones")
    const nobody = await ask(claudeMentor, "member_sessions", { name: "zzz" })
    expect(nobody.message).toMatch(/Nobody/)
  })

  test("refuse dates that don't exist or run backwards", async () => {
    const { claudeMentor } = await setup()
    for (const from of ["2027-02-30", "January", "2027-1-9"]) {
      const { isError, text } = await callTool(claudeMentor, "hours_summary", { from })
      expect(isError, from).toBe(true)
      expect(text).toMatch(/YYYY-MM-DD/)
    }
    const backwards = { from: "2027-01-10", to: "2027-01-01" }
    expect(await callTool(claudeMentor, "hours_summary", backwards)).toEqual({
      isError: true,
      text: "End date must be after start date",
    })
  })

  test("cap a long list and say how much is missing", async () => {
    const { t, claudeMentor } = await setup()
    await t.run(async (ctx) => {
      for (let i = 0; i < 120; i++) {
        await ctx.db.insert("teamMembers", {
          email: `extra${i}@example.com`,
          firstName: "Extra",
          lastName: `Person ${i}`,
          memberId: String(5_000_000_000 + i),
          type: "student",
        })
      }
    })
    const all = await ask(claudeMentor, "member_hours")
    expect(all.items).toHaveLength(100)
    expect(all.showing).toMatch(/^100 of 124/)
  })
})
