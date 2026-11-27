import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordRun, RunRecord, RUN_LOG_ENV, runLogPath } from "../src/run-log.ts";

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "autodev-run-log-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  await writeFile(join(dir, "a.txt"), "a\n");
  git("add", "a.txt");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
  return dir;
}

const treeOf = (dir: string, rev: string) =>
  execFileSync("git", ["rev-parse", `${rev}^{tree}`], { cwd: dir, encoding: "utf8" }).trim();

test("共通の .git の下に、コマンドと作業ツリーのハッシュを 1 行ずつ足す", async () => {
  const dir = await repo();
  const saved = process.env[RUN_LOG_ENV];
  delete process.env[RUN_LOG_ENV];
  try {
    const file = runLogPath(dir);
    assert.ok(file?.endsWith(join(".git", "autodev", "runs.jsonl")), String(file));
    recordRun("screenshot", 0, ["out.png"], dir);
    // コミットしていない変更は、記録のツリーに入り、本物の索引には入らない
    await writeFile(join(dir, "b.txt"), "b\n");
    recordRun("screenshot", 1, [], dir);
    const [first, second] = (await readFile(file!, "utf8"))
      .trim()
      .split("\n")
      .map((line) => RunRecord.parse(JSON.parse(line)));
    assert.equal(first?.tool, "screenshot");
    assert.equal(first?.exitCode, 0);
    assert.equal(first?.branch, "main");
    assert.equal(first?.tree, treeOf(dir, "HEAD"));
    assert.deepEqual(first?.artifacts, [join(dir, "out.png")]);
    assert.equal(second?.exitCode, 1);
    assert.notEqual(second?.tree, first?.tree);
    const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: dir, encoding: "utf8" });
    assert.equal(staged, "");
  } finally {
    if (saved !== undefined) process.env[RUN_LOG_ENV] = saved;
    await rm(dir, { recursive: true, force: true });
  }
});

test("AUTODEV_RUN_LOG があれば、そこに書く", async () => {
  const dir = await repo();
  const saved = process.env[RUN_LOG_ENV];
  process.env[RUN_LOG_ENV] = join(dir, "elsewhere", "runs.jsonl");
  try {
    recordRun("verify:app", 0, [], dir);
    const line = (await readFile(join(dir, "elsewhere", "runs.jsonl"), "utf8")).trim();
    assert.equal(RunRecord.parse(JSON.parse(line)).tool, "verify:app");
  } finally {
    if (saved === undefined) delete process.env[RUN_LOG_ENV];
    else process.env[RUN_LOG_ENV] = saved;
    await rm(dir, { recursive: true, force: true });
  }
});
