// 検証の道具（autodev screenshot、プロジェクトの verify:app など）が、実行のたびに残す記録。
// done のメモの「動かした: `コマンド` → 結果」は文字で書くだけなので、ボード（devboard）がこの記録と照らして、
// 実際に動かしたかを確かめる。git の外（共通の .git の下）に 1 行ずつ足すので、worktree をまたいで 1 か所に集まる
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

export const RunRecord = z.strictObject({
  v: z.literal(1),
  at: z.string(),
  // メモのコマンドと照らす名前。コマンドの語（`pnpm verify:app` の verify:app、`autodev screenshot` の screenshot）と同じにする
  tool: z.string().min(1),
  argv: z.array(z.string()),
  cwd: z.string(),
  branch: z.string().nullable(),
  head: z.string().nullable(),
  // コミットしていない変更も含めた作業ツリーのハッシュ。どの中身を動かしたかを、後からコミットのツリーと比べるため
  tree: z.string().nullable(),
  exitCode: z.number().int(),
  artifacts: z.array(z.string()),
});
export type RunRecord = z.infer<typeof RunRecord>;

// 置き場所の既定は <git の共通のディレクトリ>/autodev/runs.jsonl。使い捨てのボードやテストでは AUTODEV_RUN_LOG で向ける
export const RUN_LOG_ENV = "AUTODEV_RUN_LOG";

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    return (
      execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null
    );
  } catch {
    return null;
  }
}

export function runLogPath(cwd: string): string | null {
  if (process.env[RUN_LOG_ENV]) return resolve(process.env[RUN_LOG_ENV]);
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return common && join(common, "autodev", "runs.jsonl");
}

// 本物の索引の写しに作業ツリーを足して書く。写しから始めるので、変わっていないファイルを読み直さずに済む
function workingTree(cwd: string): string | null {
  const index = git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  if (!index) return null;
  const dir = mkdtempSync(join(tmpdir(), "autodev-run-index-"));
  try {
    const copy = join(dir, "index");
    copyFileSync(index, copy);
    const env = { ...process.env, GIT_INDEX_FILE: copy };
    execFileSync("git", ["add", "-A"], { cwd, env, stdio: "ignore" });
    return git(cwd, ["write-tree"], env);
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function describeRun(
  tool: string,
  exitCode: number,
  artifacts: string[],
  cwd = process.cwd(),
  argv = process.argv.slice(2),
): RunRecord {
  return {
    v: 1,
    at: new Date().toISOString(),
    tool,
    argv,
    cwd,
    branch: git(cwd, ["branch", "--show-current"]),
    head: git(cwd, ["rev-parse", "HEAD"]),
    tree: workingTree(cwd),
    exitCode,
    artifacts: artifacts.map((file) => resolve(cwd, file)),
  };
}

// 記録が書けなくても、検証そのものの結果は変えない。書けなかったことは標準エラーに出す
export function recordRun(tool: string, exitCode: number, artifacts: string[], cwd = process.cwd()): void {
  const file = runLogPath(cwd);
  if (!file) {
    console.error(`実行の記録を残せなかった: ${cwd} は git のリポジトリではない（${RUN_LOG_ENV} で置き場所を指せる）`);
    return;
  }
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(describeRun(tool, exitCode, artifacts, cwd))}\n`);
  } catch (error) {
    console.error(`実行の記録を残せなかった: ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
