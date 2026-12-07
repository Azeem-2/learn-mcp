import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import type { ReactNode } from "react";

type Result = Awaited<ReturnType<App["callServerTool"]>>;

// The tool's data, or its error message. Clients that drop structuredContent still send the JSON text block.
export function readResult<Data>(result: Result): { data?: Data; problem?: string } {
  const texts = (result.content ?? []).flatMap((block) => block.type === "text" ? [block.text] : []);
  if (result.isError) return { problem: texts[0] ?? "Something went wrong." };
  if (result.structuredContent) return { data: result.structuredContent as Data };
  try {
    return { data: JSON.parse(texts.at(-1) ?? "") as Data };
  } catch {
    return { problem: "The result could not be shown here. Ask for a smaller one." };
  }
}

// Calls one of the server's tools through the host, with the same sign-in and the same checks as the model's calls.
export async function callTool<Data>(app: App, name: string, args: Record<string, unknown>) {
  try {
    return readResult<Data>(await app.callServerTool({ name, arguments: args }));
  } catch {
    return { problem: "The app could not reach the server." };
  }
}

type Props<Data> = { children: (data: Data, app: App, input: Record<string, unknown>) => ReactNode };

// Connects to the host, follows its theme and waits for the tool's result.
export function Widget<Data>({ children }: Props<Data>) {
  const [input, setInput] = useState<Record<string, unknown>>({});
  const [result, setResult] = useState<{ data?: Data; problem?: string; version: number }>({ version: 0 });
  const { app, error } = useApp({
    appInfo: { name: "Stockroom Inventory", version: "1.2.0" },
    capabilities: {},
    onAppCreated(created) {
      created.ontoolinput = (params) => setInput(params.arguments ?? {});
      created.ontoolresult = (params) => setResult(({ version }) => ({ ...readResult<Data>(params), version: version + 1 }));
      created.ontoolcancelled = () => setResult(({ version }) => ({ problem: "This request was cancelled.", version: version + 1 }));
    },
  });
  useHostStyles(app, app?.getHostContext());

  const problem = error ? "The app could not connect to this client." : result.problem;
  if (problem) return <main><p className="problem" role="alert">{problem}</p></main>;
  if (!app || !result.data) return <main><p className="quiet" role="status">Loading…</p></main>;
  // A new result starts the widget again, so nothing from the last one stays on screen.
  return <main key={result.version}>{children(result.data, app, input)}</main>;
}

// Amounts use company currency in headings and plain formatted numbers in cells.
export const money = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export { safeText } from "./text";
