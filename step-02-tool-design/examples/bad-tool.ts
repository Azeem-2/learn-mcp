import { z } from "zod";

// Deliberately vague teaching example. No server imports or registers this definition.
export const badTool = {
  name: "do",
  description: "",
  inputSchema: z.looseObject({}),
};
