import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import type { ClawConfig } from "../config.js";
import { readApprovedFile } from "../trust.js";

export interface Skill {
  name: string;
  description: string;
  body: string;
  file: string;
}

/**
 * Skills live in <homeDir>/skills/<name>/SKILL.md or <workdir>/.claw/skills/<name>/SKILL.md.
 * The frontmatter `name` and `description` describe the skill; the body is injected as
 * additional system context when the user invokes it via /<name>.
 */
export function listSkills(config: ClawConfig): Skill[] {
  // Same gate as project agents: a skill body is injected as system context.
  const projectDir = path.join(config.workdir, ".claw", "skills");
  const dirs = [
    path.join(config.homeDir, "skills"),
    ...(config.trustProjectDefinitions === true ? [projectDir] : []),
  ];
  const skills: Skill[] = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir)) {
      const skillFile = path.join(dir, entry, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      try {
        const text = dir === projectDir ? readApprovedFile(config, skillFile) : fs.readFileSync(skillFile, "utf8");
        if (text === null) continue;
        const parsed = matter(text);
        skills.push({
          name: parsed.data?.name ?? entry,
          description: parsed.data?.description ?? "",
          body: parsed.content.trim(),
          file: skillFile,
        });
      } catch (e: any) {
        console.warn(`[claw] ignoring malformed skill ${skillFile}: ${e?.message ?? e}`);
      }
    }
  }
  return skills;
}

export function findSkill(config: ClawConfig, name: string): Skill | undefined {
  return listSkills(config).find((s) => s.name === name);
}
