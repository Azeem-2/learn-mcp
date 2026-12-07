import { tracing } from "cloudflare:workers";
import type { AuditResult } from "./audit";

export type ToolCallLog = {
  tool: string;
  orgId: string;
  userId: string;
  requestId: string;
  durationMs: number;
  result: AuditResult;
  errorType: string | null;
};

export type SpanAttributes = Record<string, string | number | boolean>;

// Carries the safe error type from attempt() back to guardTools without adding fields to the MCP response.
const resultErrorTypes = new WeakMap<object, string>();

export function errorTypeOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export function tagErrorType<T extends object>(result: T, errorType: string): T {
  resultErrorTypes.set(result, errorType);
  return result;
}

export function readErrorType(result: unknown): string | undefined {
  return result !== null && typeof result === "object" ? resultErrorTypes.get(result) : undefined;
}

// One structured JSON log line per tool call. Picks only the allowed fields so tool arguments,
// secrets and personal data can never be logged.
export function logToolCall(entry: ToolCallLog): void {
  console.log(JSON.stringify({
    tool: entry.tool,
    orgId: entry.orgId,
    userId: entry.userId,
    requestId: entry.requestId,
    durationMs: entry.durationMs,
    result: entry.result,
    errorType: entry.errorType,
  }));
}

// Wraps database, queue, workflow and tool work in a Cloudflare custom span, recording only safe
// attributes and error types (never raw error messages, SQL or user data).
export function withSpan<T>(
  name: string,
  attributes: SpanAttributes,
  work: (span: Span) => Promise<T>,
): Promise<T> {
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      const value = await work(span);
      span.setStatus({ code: "ok" });
      return value;
    } catch (error) {
      const type = errorTypeOf(error);
      span.setAttribute("error.type", type);
      span.setStatus({ code: "error", message: type });
      throw error;
    }
  });
}
