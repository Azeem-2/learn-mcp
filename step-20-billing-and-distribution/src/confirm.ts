import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
} from "@modelcontextprotocol/server";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canonicalJson } from "./subscriptions";
import type { Tenant } from "./tenant";
import { success, ToolError } from "./tools/shared";
import type { ToolContext, ToolResult } from "./tools/shared";
import { userStateFor } from "./user-state";

export const confirmationTtlSeconds = 300;
const confirmKey = "confirm";
const confirmationStateSchema = z.strictObject({ id: z.uuid() });
const elicitAnswerSchema = z.strictObject({ confirmation: z.string().max(200) });
type ConfirmationState = z.infer<typeof confirmationStateSchema>;
type ConfirmationMode = "elicit" | "fallback" | "url";

export const confirmationInputFields = {
  confirmationToken: z.string().min(1).max(2_000).optional()
    .describe("Sealed confirmation token returned by the first call when the client does not support elicitation"),
  confirmationText: z.string().max(200).optional()
    .describe("The exact word or number the confirmation prompt asked the user to type"),
};

export const confirmationRequiredSchema = z.strictObject({
  confirmationRequired: z.literal(true),
  summary: z.string(),
  prompt: z.string(),
  confirmationToken: z.string(),
});

// Preserves top-level type: "object" for MCP outputSchema while strictly accepting either the action
// result or a fallback confirmation challenge (never a partial mix of both).
export function withConfirmationOutput<Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>) {
  const optionalAction = Object.fromEntries(
    Object.entries(schema.shape).map(([key, field]) => [key, (field as z.ZodType).optional()]),
  );
  const optionalConfirm = Object.fromEntries(
    Object.entries(confirmationRequiredSchema.shape).map(([key, field]) => [key, field.optional()]),
  );
  return z.strictObject({ ...optionalAction, ...optionalConfirm })
    .refine((value) => schema.safeParse(value).success || confirmationRequiredSchema.safeParse(value).success);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Decides from declared client capabilities on both protocol versions: per-request _meta on 2026-07-28,
// or initialize capabilities on 2025-11-25. A bare elicitation: {} implies form support; url-only does not.
export function clientSupportsFormElicitation(server: McpServer, ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const declared = envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities();
  if (!isRecord(declared) || !isRecord(declared.elicitation)) return false;
  const { form, url } = declared.elicitation;
  return isRecord(form) || (form === undefined && url === undefined);
}

// URL-mode elicitation is declared explicitly via capabilities.elicitation.url.
export function clientSupportsUrlElicitation(server: McpServer, ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const declared = envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities();
  return isRecord(declared) && isRecord(declared.elicitation) && isRecord(declared.elicitation.url);
}

async function hashArguments(args: Record<string, unknown>): Promise<string> {
  const { confirmationToken: _token, confirmationText: _text, ...actionArgs } = args;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(actionArgs)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function confirmationCodec(
  env: Env,
  tenant: Tenant,
  tool: string,
  argsHash: string,
  mode: ConfirmationMode,
) {
  return createRequestStateCodec<ConfirmationState>({
    key: env.REQUEST_STATE_SECRET,
    ttlSeconds: confirmationTtlSeconds,
    // The codec signs this binding tag in constant time, so a state from another company, user,
    // tool, argument set or flow mode is refused without leaking any identifiers into the payload.
    bind: (ctx) => [ctx.mcpReq.method, tenant.orgId, tenant.userId, tool, argsHash, mode].join("\0"),
  });
}

async function verifyState(
  codec: ReturnType<typeof confirmationCodec>,
  token: string,
  ctx: ServerContext,
): Promise<ConfirmationState> {
  let rawPayload: unknown;
  try {
    rawPayload = await codec.verify(token, ctx);
  } catch {
    throw new ToolError("Confirmation refused: the confirmation state is invalid, expired, or does not match this request. Start again.");
  }
  const parsed = confirmationStateSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new ToolError("Confirmation refused: the confirmation state is invalid, expired, or does not match this request. Start again.");
  }
  return parsed.data;
}

async function spendState(env: Env, tenant: Tenant, id: string): Promise<void> {
  let spent: boolean;
  try {
    // Keep the spent ID slightly past the 5-minute HMAC expiry so clock rounding can never reopen replay.
    spent = await userStateFor(env, tenant).spendConfirmation(id, Date.now() + (confirmationTtlSeconds + 60) * 1000);
  } catch (error) {
    console.error("Confirmation spend failed", { errorType: error instanceof Error ? error.name : typeof error });
    throw new ToolError("Could not verify your confirmation right now. Try again shortly.");
  }
  if (!spent) {
    throw new ToolError("Confirmation refused: this confirmation was already used. Start again.");
  }
}

export type ConfirmationSpec = {
  tool: string;
  args: Record<string, unknown>;
  confirmationToken?: string;
  confirmationText?: string;
  summary: string;
  expectedText: string;
  failureMessage: string;
};

// Guards every destructive or irreversible tool with form elicitation (or a sealed two-call fallback
// when the client does not declare form elicitation). Spends the state ID before running the action.
export async function withConfirmation<T extends ToolResult>(
  server: McpServer,
  { env, tenant }: ToolContext,
  ctx: ServerContext,
  spec: ConfirmationSpec,
  action: () => Promise<T>,
): Promise<T | ToolResult | ReturnType<typeof inputRequired>> {
  const argsHash = await hashArguments(spec.args);
  const supportsElicitation = clientSupportsFormElicitation(server, ctx);
  const mode: ConfirmationMode = supportsElicitation ? "elicit" : "fallback";
  const codec = confirmationCodec(env, tenant, spec.tool, argsHash, mode);
  const prompt = `Type "${spec.expectedText}" to confirm.`;
  let state: ConfirmationState;

  if (supportsElicitation) {
    const rawState = ctx.mcpReq.requestState();
    const hasRetryInput = ctx.mcpReq.inputResponses !== undefined || ctx.mcpReq.droppedInputResponseKeys !== undefined;
    const hasFallbackArgs = spec.confirmationToken !== undefined || spec.confirmationText !== undefined;
    if (rawState === undefined) {
      if (hasRetryInput || hasFallbackArgs) {
        throw new ToolError("Confirmation refused: missing confirmation state. Start again.");
      }
      const requestState = await codec.mint({ id: crypto.randomUUID() }, ctx);
      return inputRequired({
        requestState,
        inputRequests: {
          [confirmKey]: inputRequired.elicit({
            message: `${spec.summary} ${prompt}`,
            requestedSchema: {
              type: "object",
              properties: {
                confirmation: { type: "string", title: "Confirmation", description: prompt },
              },
              required: ["confirmation"],
            },
          }),
        },
      });
    }
    if (typeof rawState !== "string") {
      throw new ToolError("Confirmation refused: missing confirmation state. Start again.");
    }
    // Verify signature, expiry and binding before checking the answer so invalid tokens never leak expectedText.
    state = await verifyState(codec, rawState, ctx);
    const view = inputResponse(ctx.mcpReq.inputResponses, confirmKey);
    if (ctx.mcpReq.droppedInputResponseKeys?.includes(confirmKey) || view.kind !== "elicit") {
      throw new ToolError("Confirmation refused: missing confirmation answer. Start again.");
    }
    if (view.action === "decline" || view.action === "cancel") {
      throw new ToolError("Action cancelled: confirmation was declined.");
    }
    const answer = acceptedContent(ctx.mcpReq.inputResponses, confirmKey, elicitAnswerSchema);
    if (!answer || answer.confirmation.trim() !== spec.expectedText) {
      throw new ToolError(`Confirmation refused: expected "${spec.expectedText}". Start again.`);
    }
  } else {
    if (ctx.mcpReq.requestState() !== undefined || ctx.mcpReq.inputResponses !== undefined) {
      throw new ToolError("Confirmation refused: this client does not declare form elicitation. Use confirmationToken and confirmationText.");
    }
    if (spec.confirmationToken === undefined && spec.confirmationText === undefined) {
      const confirmationToken = await codec.mint({ id: crypto.randomUUID() }, ctx);
      return success(
        `Confirmation required: ${spec.summary} Ask the user to type "${spec.expectedText}" to confirm, then call ${spec.tool} again with the same arguments, confirmationToken and confirmationText.`,
        { confirmationRequired: true, summary: spec.summary, prompt, confirmationToken },
      );
    }
    if (spec.confirmationToken === undefined) {
      throw new ToolError("Confirmation refused: missing confirmationToken. Start again.");
    }
    state = await verifyState(codec, spec.confirmationToken, ctx);
    if (typeof spec.confirmationText !== "string" || spec.confirmationText.trim() !== spec.expectedText) {
      throw new ToolError(`Confirmation refused: expected "${spec.expectedText}". Start again.`);
    }
  }

  await spendState(env, tenant, state.id);

  // The confirmation is already spent. If the action fails, tell the user to start a fresh confirmation.
  try {
    return await action();
  } catch (error) {
    if (error instanceof ToolError) {
      throw new ToolError(`${error.message} Your confirmation was used; start again to retry.`);
    }
    console.error(`${spec.tool} failed`, { errorType: error instanceof Error ? error.name : typeof error });
    throw new ToolError(`${spec.failureMessage} Your confirmation was used; start again to retry.`);
  }
}

export type UrlElicitationTarget = { url: string; message?: string };

export type UrlElicitationSpec<T extends UrlElicitationTarget = UrlElicitationTarget> = {
  tool: string;
  key: string;
  args: Record<string, unknown>;
  message: string;
  createUrl: () => Promise<T>;
  onFallback: (created: T) => ToolResult;
  onAccept: () => ToolResult;
  onDecline: () => ToolResult;
};

// Reuses the same HMAC-sealed requestState and single-use spend check for URL-mode elicitation (e.g. Stripe Checkout),
// with a plain link fallback when the client does not declare elicitation.url.
export async function withUrlElicitation<T extends UrlElicitationTarget>(
  server: McpServer,
  { env, tenant }: ToolContext,
  ctx: ServerContext,
  spec: UrlElicitationSpec<T>,
): Promise<ToolResult | ReturnType<typeof inputRequired>> {
  const argsHash = await hashArguments(spec.args);
  const codec = confirmationCodec(env, tenant, spec.tool, argsHash, "url");
  const rawState = ctx.mcpReq.requestState();

  if (rawState !== undefined) {
    if (!clientSupportsUrlElicitation(server, ctx)) {
      throw new ToolError("Confirmation refused: this client does not declare URL elicitation.");
    }
    if (typeof rawState !== "string") {
      throw new ToolError("Confirmation refused: missing confirmation state. Start again.");
    }
    const state = await verifyState(codec, rawState, ctx);
    const view = inputResponse(ctx.mcpReq.inputResponses, spec.key);
    if (ctx.mcpReq.droppedInputResponseKeys?.includes(spec.key) || view.kind !== "elicit") {
      throw new ToolError("Confirmation refused: missing elicitation answer. Start again.");
    }
    await spendState(env, tenant, state.id);
    return view.action === "accept" ? spec.onAccept() : spec.onDecline();
  }

  if (ctx.mcpReq.inputResponses !== undefined || ctx.mcpReq.droppedInputResponseKeys !== undefined) {
    throw new ToolError("Confirmation refused: missing confirmation state. Start again.");
  }

  const created = await spec.createUrl();
  if (!clientSupportsUrlElicitation(server, ctx)) {
    return spec.onFallback(created);
  }
  const requestState = await codec.mint({ id: crypto.randomUUID() }, ctx);
  return inputRequired({
    requestState,
    inputRequests: {
      [spec.key]: inputRequired.elicitUrl({ message: created.message ?? spec.message, url: created.url }),
    },
  });
}
