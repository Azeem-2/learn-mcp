import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const maxNameLength = 100;
const nameSchema = z.string({ error: "Enter the name as text." })
  .regex(/^[^\x00-\x1f\x7f-\x9f]*$/u, "Name cannot contain control characters.")
  .regex(/\S/u, "Enter a name with at least one non-space character.")
  // JSON Schema counts Unicode code points, which may use two JavaScript code units.
  .refine((name) => Array.from(name).length <= maxNameLength, `Use at most ${maxNameLength} characters for the name, including surrounding spaces.`)
  .meta({ minLength: 1, maxLength: maxNameLength });

// Reject unexpected fields so callers can spot a misspelled argument.
const greetInput = z.strictObject({
  name: nameSchema.describe("The name of the person to greet, up to 100 characters including surrounding spaces."),
});
const greetOutput = z.strictObject({
  name: nameSchema,
  greeting: z.string().min(1),
});

const timezoneSchema = z.string().min(1).max(100).refine((timezone) => {
  // Intl also accepts UTC offsets. This tool accepts named zones.
  if (/^[+-]/.test(timezone)) return false;

  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}, "Use an IANA timezone such as Asia/Karachi or UTC.");

const timeInput = z.strictObject({
  timezone: timezoneSchema.optional().describe("IANA timezone. Defaults to UTC."),
});
const timeOutput = z.strictObject({
  timezone: timezoneSchema,
  isoTime: z.iso.datetime(),
  localTime: z.string().min(1),
});

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};

export function createServer(): McpServer {
  // Each server owns the SDK state for one request, even when requests overlap.
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet by name",
      description: "Return a friendly greeting for a person by name.",
      inputSchema: greetInput,
      // The SDK validates the result so clients can rely on the advertised shape.
      outputSchema: greetOutput,
      annotations: readOnly,
    },
    ({ name: inputName }) => {
      const name = inputName.trim();
      const result: z.infer<typeof greetOutput> = { name, greeting: `Hello, ${name}!` };
      return {
        content: [{ type: "text", text: result.greeting }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get current time",
      description: "Return the current time in an IANA timezone, or in UTC when no timezone is supplied.",
      inputSchema: timeInput,
      outputSchema: timeOutput,
      annotations: readOnly,
    },
    ({ timezone: inputTimezone = "UTC" }) => {
      const now = new Date();
      const formatter = new Intl.DateTimeFormat("en-GB", {
        timeZone: inputTimezone,
        dateStyle: "medium",
        timeStyle: "long",
        hourCycle: "h23",
      });
      const timezone = formatter.resolvedOptions().timeZone;
      const localTime = formatter.format(now);
      const result: z.infer<typeof timeOutput> = { timezone, isoTime: now.toISOString(), localTime };
      return {
        content: [{ type: "text", text: `The time in ${timezone} is ${localTime}.` }],
        structuredContent: result,
      };
    },
  );

  return server;
}
