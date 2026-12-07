import type { McpRequestContext } from "@modelcontextprotocol/server";
import { companyClaim } from "./auth";
import { findMembership } from "./membership";
import type { Role } from "./membership";

// Who is calling. Built only from a verified token and the membership table, never from tool input.
export type Identity = { userId: string; orgId: string; role: Role };

export async function resolveIdentity(db: D1Database, claims: Record<string, unknown>): Promise<Identity | null> {
  if (typeof claims.sub !== "string") return null;
  const membership = await findMembership(db, claims.sub, claims[companyClaim]);
  return membership && { userId: claims.sub, ...membership };
}

export function identityOf({ authInfo }: McpRequestContext): Identity {
  const identity = authInfo?.extra?.identity as Identity | undefined;
  if (!identity) throw new Error("An MCP server was requested without a verified identity.");
  return identity;
}
