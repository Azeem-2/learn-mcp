import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import type { BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { memberAc, ownerAc } from "better-auth/plugins/organization/access";
import { fetchClientMetadata, isAllowedMetadataUrl } from "./client-metadata";
import { createPersonalCompany, findMembership, firstCompanyOf } from "./membership";

export const mcpScope = "mcp:tools";
export const scopes = {
  read: "inventory:read",
  write: "inventory:write",
  admin: "company:admin",
} as const;
export type ToolScope = (typeof scopes)[keyof typeof scopes];
export const mcpScopes = [mcpScope, scopes.read, scopes.write, scopes.admin] as const;
export const companyClaim = "org_id";

export type AuthEnv = { AUTH_DB: D1Database; BETTER_AUTH_URL: string; BETTER_AUTH_SECRET: string };

export function mcpResource(env: Pick<AuthEnv, "BETTER_AUTH_URL">) {
  return new URL("/mcp", env.BETTER_AUTH_URL).href;
}

export function authOptions(env: AuthEnv) {
  return {
    appName: "Stockroom Inventory",
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    database: env.AUTH_DB,
    emailAndPassword: { enabled: true, minPasswordLength: 12 },
    disabledPaths: [
      // Issues session JWTs signed with the same key as access tokens. MCP clients never need it.
      "/token",
      // Would show every member's email to staff. Managers have the list_company_members tool.
      "/organization/list-members", "/organization/get-full-organization",
      // Could leave a company without a manager, or give someone a role the tools don't know.
      "/organization/leave", "/organization/remove-member", "/organization/update-member-role", "/organization/update", "/organization/invite-member",
      // Clients register themselves, and nothing here edits a profile.
      "/oauth2/create-client", "/oauth2/update-client", "/update-user",
    ],
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // The user may have picked another company in a second tab. Grant only the one the page named.
        if (ctx.path === "/oauth2/consent") {
          const session = await getSessionFromCtx(ctx);
          if (ctx.headers?.get("x-company") !== session?.session.activeOrganizationId) {
            throw new APIError("CONFLICT", { message: "Your company changed while this page was open. Start again from your AI app." });
          }
        }
        // Signing out would make this server call whatever address an anonymous client chose.
        if (ctx.path === "/oauth2/register" && ctx.body?.backchannel_logout_uri) {
          throw new APIError("BAD_REQUEST", { error: "invalid_client_metadata", error_description: "backchannel_logout_uri is not supported." });
        }
      }),
    },
    // Workers don't share memory, so the limits that slow down password guessing live in D1.
    rateLimit: { enabled: true, storage: "database" },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    databaseHooks: {
      user: { create: { before: async (user) => ({ data: { ...user, name: user.name.slice(0, 80) } }) } },
      session: {
        create: {
          // Each session starts in one of the user's companies. The first sign-in creates a personal one.
          before: async (session) => {
            await createPersonalCompany(env.AUTH_DB, session.userId);
            return { data: { ...session, activeOrganizationId: await firstCompanyOf(env.AUTH_DB, session.userId) } };
          },
        },
      },
    },
    plugins: [
      organization({
        roles: { admin: ownerAc, member: memberAc },
        creatorRole: "admin",
        // Everyone already gets a personal company. People join other companies by invitation.
        allowUserToCreateOrganization: false,
        disableOrganizationDeletion: true,
        // Anyone can sign up with anyone's email, so only a verified one proves who was invited.
        requireEmailVerificationOnInvitation: true,
        organizationHooks: {
          // Invitations outlive their sender's rights. Without this check, a removed manager could return
          // through an invitation they had sent to another of their addresses.
          beforeAcceptInvitation: async ({ invitation }) => {
            const inviter = await findMembership(env.AUTH_DB, invitation.inviterId, invitation.organizationId);
            if (inviter?.role !== "manager") throw new APIError("FORBIDDEN", { message: "This invitation is no longer valid. Ask for a new one." });
          },
        },
      }),
      jwt({ disableSettingJwtHeader: true }),
      // mcp() is the OAuth server. It binds every token to this one MCP endpoint.
      mcp({
        resource: mcpResource(env),
        loginPage: "/sign-in",
        consentPage: "/consent",
        scopes: ["openid", "profile", "email", "offline_access", ...mcpScopes],
        // Strict replay protection: a refresh token works once.
        refreshTokenReuseInterval: 0,
        // Claude and ChatGPT exchange tokens from their own servers, so many customers share one address.
        rateLimit: { token: { window: 60, max: 600 } },
        // The fallback for clients without a metadata document.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Lets desktop clients such as the MCP Inspector register their http://localhost callback.
        clientRegistrationDefaultApplicationType: "infer",
        // Between sign-in and consent, the user picks the company this connection is for.
        postLogin: {
          page: "/choose-company",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            if (!isContinuation) return true;
            return !await findMembership(env.AUTH_DB, user.id, session.activeOrganizationId);
          },
          consentReferenceId: async ({ user, session }) => {
            const membership = await findMembership(env.AUTH_DB, user.id, session.activeOrganizationId);
            if (!membership) throw new APIError("FORBIDDEN", { message: "Choose a company you belong to." });
            return membership.orgId;
          },
        },
        // Runs for new and refreshed tokens, so leaving a company also ends its refreshes.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          const membership = user && await findMembership(env.AUTH_DB, user.id, referenceId);
          if (!membership) throw new APIError("BAD_REQUEST", { error: "invalid_grant", error_description: "You no longer belong to this company. Connect again." });
          return { [companyClaim]: membership.orgId };
        },
      }),
      cimd({
        fetchClientMetadataResource: fetchClientMetadata,
        isMetadataDocumentUrlAllowed: isAllowedMetadataUrl,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  } satisfies BetterAuthOptions;
}

// Create one instance per request. A shared instance can hold promises that belong to an earlier
// request, which the Workers runtime doesn't let a later request wait for.
export function createAuth(env: AuthEnv) {
  return betterAuth(authOptions(env));
}

export type Auth = ReturnType<typeof createAuth>;
