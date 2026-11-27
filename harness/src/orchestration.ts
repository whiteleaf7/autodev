// 司令塔の手順（harness/rules/orchestration.md）を出す。
//   autodev orchestration
// 作業者の文脈を小さく保つため、AGENTS.md の共通の規約には置かず、司令塔だけがこれで読む

import { readFileSync } from "node:fs";
import { join } from "node:path";

export const ORCHESTRATION_PATH = join(import.meta.dirname, "../rules/orchestration.md");

if (import.meta.main) {
  process.stdout.write(readFileSync(ORCHESTRATION_PATH, "utf8"));
}
