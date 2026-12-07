import { SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import type { SkillSource } from "@modelcontextprotocol/server/ext/skills";
import type { McpServer } from "@modelcontextprotocol/server";
import weeklyReorderReview from "../skills/weekly-reorder-review/SKILL.md";
import { getPlaybook, renderPlaybook } from "./playbook";
import type { ToolContext } from "./tools/shared";

const baseUri = "skill://stockroom";
export const sharedSkillUri = `${baseUri}/weekly-reorder-review/SKILL.md`;
export const playbookSkillUri = `${baseUri}/company-playbook/SKILL.md`;
export const weeklyReorderReviewMarkdown = weeklyReorderReview;

function canonicalUri(uri: string): string | null {
  try {
    return new URL(uri).href;
  } catch {
    return null;
  }
}

export function registerSkills(server: McpServer, { tenant, inTenant }: ToolContext) {
  const sharedEntry = () => skillEntry("weekly-reorder-review", { "SKILL.md": weeklyReorderReview }, { baseUri });

  // Always read the playbook for the authenticated company; the URI never carries or chooses a company.
  async function loadPlaybookMarkdown(): Promise<string | null> {
    try {
      const playbook = await inTenant((query) => getPlaybook(query, tenant.orgId));
      return playbook ? renderPlaybook(playbook) : null;
    } catch (error) {
      // Log only the error type so connection details or customer data never reach logs.
      console.error("Playbook load failed", { errorType: error instanceof Error ? error.name : typeof error });
      return null;
    }
  }

  const source: SkillSource = {
    async list() {
      const skills = [await sharedEntry()];
      const markdown = await loadPlaybookMarkdown();
      if (markdown) skills.push(await skillEntry("company-playbook", { "SKILL.md": markdown }, { baseUri }));
      return { skills };
    },
    async get(uri) {
      const target = canonicalUri(uri);
      if (target === sharedSkillUri) return sharedEntry();
      if (target === playbookSkillUri) {
        const markdown = await loadPlaybookMarkdown();
        return markdown ? skillEntry("company-playbook", { "SKILL.md": markdown }, { baseUri }) : undefined;
      }
      return undefined;
    },
    async read(uri) {
      const target = canonicalUri(uri);
      if (target === sharedSkillUri) return { text: weeklyReorderReview, mimeType: "text/markdown" };
      if (target === playbookSkillUri) {
        const markdown = await loadPlaybookMarkdown();
        return markdown ? { text: markdown, mimeType: "text/markdown" } : undefined;
      }
      return undefined;
    },
  };

  // Per-company skill lists and files must stay private so no shared cache serves one company's playbook to another.
  new SkillsExtension({ source, baseUri, cacheHint: { ttlMs: 0, cacheScope: "private" } }).attach(server);
}
