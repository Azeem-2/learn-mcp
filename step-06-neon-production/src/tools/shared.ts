import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Query } from "../database";
import type { Identity } from "../identity";

export const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
export const rowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));
export type Row = z.infer<typeof rowSchema>;
// Postgres has no year 0 and can't store a NUL character.
export const date = z.iso.date().refine((value) => value >= "0001", "Use a year from 0001.");
export const storable = (text: string) => !text.includes("\0");
export const dateRange = {
  from: date.optional().describe("First order date to include, YYYY-MM-DD"),
  to: date.optional().describe("Last order date to include, YYYY-MM-DD"),
};

// A message the model may read and act on. Anything else that goes wrong is reported without details.
export class ToolError extends Error {}

export type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export type ToolContext = {
  identity: Identity;
  authDb: D1Database;
  // Runs queries as the signed-in user's company, in one transaction.
  tenant: <T>(work: (query: Query) => Promise<T>) => Promise<T>;
};
export type Register = (server: McpServer, context: ToolContext) => void;

export function success(summary: string, data: Record<string, unknown>): ToolResult {
  return {
    // A compact JSON block keeps the same data available to clients that read text only.
    content: [{ type: "text", text: summary }, { type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

export async function attempt(tool: string, failure: string, work: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ToolError) return { isError: true, content: [{ type: "text", text: error.message }] };
    // Log only the tool and the error's type. Raw database errors can contain customer data.
    console.error(`${tool} failed`, { errorType: error instanceof Error ? error.name : typeof error });
    return { isError: true, content: [{ type: "text", text: failure }] };
  }
}

export function requireAdmin({ role }: Identity) {
  if (role !== "admin") throw new ToolError("403 Forbidden: only a company admin can do this. Ask an admin of your company.");
}
