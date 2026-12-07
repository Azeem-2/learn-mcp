// Bundles the React widgets, their styles and the MCP Apps library into one page with no outside files,
// because the client's sandbox blocks every other address.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";

const root = path.join(import.meta.dirname, "..");

export async function buildWidgets() {
  const { outputFiles: [script] } = await build({
    entryPoints: [path.join(root, "widgets/main.tsx")], absWorkingDir: root, bundle: true, minify: true, write: false,
    format: "iife", target: "es2022", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' }, legalComments: "none",
  });
  const styles = await readFile(path.join(root, "widgets/styles.css"), "utf8");
  const page = (await readFile(path.join(root, "widgets/index.html"), "utf8"))
    .replace("/*STYLES*/", () => styles)
    // "</script" inside the code would end the script early.
    .replace("/*SCRIPT*/", () => script.text.replaceAll("</script", "<\\/script"));
  await mkdir(path.join(root, "dist"), { recursive: true });
  await writeFile(path.join(root, "dist/widgets.html"), page);
  return page.length;
}

if (process.argv[1]?.endsWith("build-widgets.ts")) console.log(`dist/widgets.html: ${Math.round(await buildWidgets() / 1024)} KB`);
