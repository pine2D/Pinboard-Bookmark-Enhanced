#!/usr/bin/env node
// Resolve all applicable rules, including overlaps and paths not yet tracked.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rulesForFile } from "./rules-lint.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
try {
  if (process.argv.length !== 3) throw new Error("用法  node scripts/rules-for.mjs <仓库相对路径>");
  const matches = rulesForFile(root, process.argv[2]);
  console.log(matches.join("\n") || "没有匹配的文件规则，请另查 AGENTS.md 任务索引");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
