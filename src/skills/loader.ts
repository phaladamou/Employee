import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { EmployeeDatabase, Skill } from "../types.js";

function baseDir(skillsDir: string): string {
  return skillsDir.startsWith("~")
    ? path.join(os.homedir(), skillsDir.slice(1))
    : skillsDir;
}

function parseSkillFile(raw: string): { description: string; instructions: string } {
  const text = raw.replace(/^\uFEFF/, "");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { description: "", instructions: text.trim() };
  }
  const [, frontmatter, body] = match;
  const descMatch = frontmatter.match(/^description:\s*(.*)$/m);
  let description = (descMatch?.[1] ?? "").trim();
  if (description.length >= 2 && description.startsWith('"') && description.endsWith('"')) {
    try {
      description = JSON.parse(description) as string;
    } catch {
      description = description.slice(1, -1);
    }
  }
  return { description, instructions: body.trim() };
}

export function loadSkills(skillsDir: string, db: EmployeeDatabase): Skill[] {
  const base = baseDir(skillsDir);
  const found: Skill[] = [];
  if (!fs.existsSync(base)) {
    return found;
  }
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const dir = path.join(base, entry.name);
    const file = path.join(dir, "SKILL.md");
    if (!fs.existsSync(file)) {
      continue;
    }
    const { description, instructions } = parseSkillFile(fs.readFileSync(file, "utf8"));
    const skill: Skill = {
      name: entry.name,
      description,
      autoActivate: true,
      instructions,
      source: "self",
      path: dir,
      enabled: true,
      installedAt: new Date().toISOString(),
    };
    db.upsertSkill(skill);
    found.push(skill);
  }
  return found;
}
