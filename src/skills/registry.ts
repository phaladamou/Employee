import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { EmployeeDatabase, Skill, localClient } from "../types.js";

function skillDirFor(skillsDir: string, name: string): string {
  const base = skillsDir.startsWith("~")
    ? path.join(os.homedir(), skillsDir.slice(1))
    : skillsDir;
  const target = path.resolve(base, name);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error(`Refusing skill path outside skills dir: ${name}`);
  }
  return target;
}

function toSkillRecord(args: {
  name: string;
  description: string;
  instructions: string;
  source: Skill["source"];
  dir: string;
}): Skill {
  return {
    name: args.name,
    description: args.description,
    autoActivate: true,
    instructions: args.instructions,
    source: args.source,
    path: args.dir,
    enabled: true,
    installedAt: new Date().toISOString(),
  };
}

function writeSkillFile(dir: string, name: string, description: string, instructions: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const frontmatter = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n`;
  fs.writeFileSync(path.join(dir, "SKILL.md"), frontmatter + instructions.trim() + "\n", "utf8");
}

export async function createSkill(
  name: string,
  description: string,
  instructions: string,
  skillsDir: string,
  db: EmployeeDatabase,
  _local: localClient,
): Promise<Skill> {
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error("createSkill: name is required");
  }
  if (typeof description !== "string" || description.trim() === "") {
    throw new Error("createSkill: description is required");
  }
  if (typeof instructions !== "string" || instructions.trim() === "") {
    throw new Error("createSkill: instructions are required");
  }
  const clean = name.trim();
  const dir = skillDirFor(skillsDir, clean);
  writeSkillFile(dir, clean, description, instructions);
  const skill = toSkillRecord({ name: clean, description, instructions, source: "self", dir });
  db.upsertSkill(skill);
  return skill;
}

export async function removeSkill(
  name: string,
  db: EmployeeDatabase,
  _local: localClient,
  skillsDir: string,
  deleteFiles: boolean,
): Promise<void> {
  db.removeSkill(name);
  if (deleteFiles) {
    fs.rmSync(skillDirFor(skillsDir, name), { recursive: true, force: true });
  }
}

function findSkillFile(root: string): string | null {
  const direct = path.join(root, "SKILL.md");
  if (fs.existsSync(direct)) {
    return direct;
  }
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const nested = path.join(root, entry.name, "SKILL.md");
      if (fs.existsSync(nested)) {
        return nested;
      }
    }
  }
  return null;
}

async function registerFromDir(
  dir: string,
  name: string,
  description: string,
  source: Skill["source"],
  skillsDir: string,
  db: EmployeeDatabase,
): Promise<Skill | null> {
  const found = findSkillFile(dir);
  if (!found) {
    return null;
  }
  const target = skillDirFor(skillsDir, name);
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(found, path.join(target, "SKILL.md"));
  const skill = toSkillRecord({
    name,
    description,
    instructions: fs.readFileSync(path.join(target, "SKILL.md"), "utf8"),
    source,
    dir: target,
  });
  db.upsertSkill(skill);
  return skill;
}

export async function installSkillFromGit(
  url: string,
  name: string,
  skillsDir: string,
  db: EmployeeDatabase,
  local: localClient,
): Promise<Skill | null> {
  if (!/^https?:\/\/.+/.test(url) && !url.startsWith("git@")) {
    throw new Error(`installSkillFromGit: refusing suspicious URL "${url}"`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-install-"));
  const sh = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
  try {
    const result = await local.exec(`git clone --depth 1 ${sh(url)} ${sh(`${tmp}/repo`)}`);
    if (result.exitCode !== 0) {
      throw new Error(`git clone failed: ${result.stderr.trim() || "unknown error"}`);
    }
    return await registerFromDir(`${tmp}/repo`, name, `Installed from ${url}`, "git", skillsDir, db);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export async function installSkillFromUrl(
  url: string,
  name: string,
  skillsDir: string,
  db: EmployeeDatabase,
  _local: localClient,
): Promise<Skill | null> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`installSkillFromUrl: invalid URL "${url}"`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`installSkillFromUrl: refusing non-http(s) URL "${url}"`);
  }
  let response: Response;
  try {
    response = await fetch(url);
  } catch (err) {
    throw new Error(
      `installSkillFromUrl: request failed for ${url}: ${(err as Error).message}`,
    );
  }
  if (!response.ok) {
    throw new Error(`installSkillFromUrl: HTTP ${response.status} for ${url}`);
  }
  const body = await response.text();
  if (body.trim() === "") {
    return null;
  }
  const target = skillDirFor(skillsDir, name);
  writeSkillFile(target, name, `Installed from ${url}`, body);
  const skill = toSkillRecord({
    name,
    description: `Installed from ${url}`,
    instructions: body,
    source: "url",
    dir: target,
  });
  db.upsertSkill(skill);
  return skill;
}
