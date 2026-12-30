import type { UserIdentity } from "convex/server"

// What Claude may touch. Not a Convex function module — the endpoint and its
// queries live in `convex/mcp.ts`.
//
// A mentor who connects Claude signs in with Clerk, and Convex accepts the
// token Claude gets back on every public function, not only at /mcp. Without
// this list, a connection described as read-only could call
// `clockSessions:deleteSession` straight on the deployment. So a Claude token
// is nobody at all except inside the functions named here; see `getIdentity`
// in authz.ts.
//
// Internal queries only. The app's public queries return emails and Member
// IDs, and listing one here would let the token read them directly.
const MCP_READS: ReadonlySet<string> = new Set(["mcp:team", "mcp:memberSessions"])

/** The switch: off unless the deployment says otherwise. */
export function mcpEnabled(): boolean {
  return process.env.MCP_ENABLED === "true"
}

/**
 * Whether this is a token Clerk issued to an app like Claude, rather than the
 * website's own session. OAuth access tokens always name the app they were
 * issued to; session tokens never do.
 */
export function isMcpIdentity(identity: UserIdentity): boolean {
  return (
    identity.client_id !== undefined ||
    identity.clientId !== undefined ||
    identity.scope !== undefined ||
    identity.scp !== undefined
  )
}

export function mcpMayCall(functionName: string): boolean {
  return mcpEnabled() && MCP_READS.has(functionName.replace(/\.js:/, ":"))
}
