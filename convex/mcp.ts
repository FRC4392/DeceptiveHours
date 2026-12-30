import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { ConvexError, v } from "convex/values"
import { httpAction, internalQuery } from "./_generated/server"
import { hasMcpSession, requireMentor } from "./authz"
import {
  completedMsForRange,
  openSessionFor,
  resolveHoursRange,
  sessionsInRange,
} from "./hours"
import { ROSTER_LIMIT } from "./limits"
import { mcpEnabled } from "./mcpAccess"
import { displayName } from "./mcpFormat"
import { buildServer } from "./mcpTools"
import { computeDisplayGrade, displayGradeValidator } from "./studentInfo"

// The MCP endpoint: how Claude reads team hours.
//
// Mentors add https://<deployment>.convex.site/mcp to Claude and sign in with
// Clerk. Every request carries the token Clerk gave Claude, Convex verifies it
// (auth.config.ts), and the tools in mcpTools.ts run as that person.
//
// Stateless: a fresh server per request, one JSON answer, no sessions.

const rangeArgs = {
  startAt: v.optional(v.number()),
  endAt: v.optional(v.number()),
}

const hoursRangeDoc = v.object({
  startAt: v.number(),
  endAt: v.optional(v.number()),
})

// These two queries are everything Claude can read. They deliberately return
// no email, Clerk id or Member ID: a Member ID is all it takes to clock someone
// in at the kiosk. `id` is for the tools to pass back, never shown to Claude.
export const team = internalQuery({
  args: rangeArgs,
  returns: v.object({
    hoursRange: hoursRangeDoc,
    members: v.array(
      v.object({
        id: v.id("teamMembers"),
        name: v.string(),
        type: v.union(v.literal("student"), v.literal("mentor")),
        grade: displayGradeValidator,
        completedMs: v.number(),
        clockedInSince: v.union(v.number(), v.null()),
      }),
    ),
  }),
  handler: async (ctx, args) => {
    await requireMentor(ctx)
    const hoursRange = await resolveHoursRange(ctx, args)
    const roster = await ctx.db.query("teamMembers").take(ROSTER_LIMIT)
    if (roster.length === ROSTER_LIMIT) {
      throw new ConvexError(`Roster exceeds ${ROSTER_LIMIT} members — pagination is required`)
    }
    const members = await Promise.all(
      roster.map(async (member) => {
        const [open, completedMs] = await Promise.all([
          openSessionFor(ctx, member._id),
          completedMsForRange(ctx, member._id, hoursRange),
        ])
        return {
          id: member._id,
          name: displayName(member),
          type: member.type,
          grade: computeDisplayGrade(member),
          completedMs,
          clockedInSince: open?.clockIn ?? null,
        }
      }),
    )
    return { hoursRange, members }
  },
})

export const memberSessions = internalQuery({
  args: { teamMemberId: v.id("teamMembers"), ...rangeArgs },
  returns: v.array(v.object({ clockIn: v.number(), clockOut: v.optional(v.number()) })),
  handler: async (ctx, { teamMemberId, ...range }) => {
    await requireMentor(ctx)
    const hoursRange = await resolveHoursRange(ctx, range)
    const sessions = await sessionsInRange(ctx, teamMemberId, hoursRange, "desc")
    return sessions.map(({ clockIn, clockOut }) => ({ clockIn, clockOut }))
  },
})

/**
 * This endpoint's address, which Claude's token has to be issued for. Must
 * match the audience in auth.config.ts. Convex sets CONVEX_SITE_URL itself.
 */
function resourceUrl(): string {
  return `${process.env.CONVEX_SITE_URL}/mcp`
}

function off(): Response {
  return new Response("Not found", { status: 404 })
}

/** RFC 9728: tells Claude which server to sign in with. */
export const protectedResource = httpAction(async () => {
  if (!mcpEnabled()) return off()
  return Response.json({
    resource: resourceUrl(),
    authorization_servers: [process.env.CLERK_JWT_ISSUER_DOMAIN],
    scopes_supported: ["profile", "email", "offline_access"],
    bearer_methods_supported: ["header"],
  })
})

export const endpoint = httpAction(async (ctx, request) => {
  if (!mcpEnabled()) return off()
  if (!(await hasMcpSession(ctx))) {
    // It has to be a 401 with this header: it's what makes Claude start, or
    // renew, a sign-in.
    const { origin, pathname } = new URL(resourceUrl())
    const metadata = `${origin}/.well-known/oauth-protected-resource${pathname}`
    return new Response("Sign in to read team hours.", {
      status: 401,
      headers: { "WWW-Authenticate": `Bearer resource_metadata="${metadata}"` },
    })
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  await buildServer(ctx).connect(transport)
  return transport.handleRequest(request)
})

/** No sessions, so there's no stream to GET and nothing to DELETE. */
export const notAllowed = httpAction(
  async () => new Response(null, { status: 405, headers: { Allow: "POST" } }),
)
