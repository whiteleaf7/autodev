// 取り込み（autodev land）のゲートは、rebase のあとのきれいな作業ツリーを見るので、HEAD と比べる検査は何も比べられない。
// そこで、取り込み先のブランチ（origin/main）と比べ直し、HEAD と比べても出ない問題（コミットのゲートを --no-verify などで通らずに入った緩め）を拾う（T-268）

import type { GateModes } from "../check-modes.ts";
import { explainedLoosenings, unexplainedRemovedTests } from "../commit.ts";
import { formatProblem, type Problem, type Repo } from "../repo.ts";
import { findRemovedTests, REMOVED_TEST, removedTestMessage } from "./gate.ts";

export const LOOSENED_SINCE_BASE = "loosened-since-base";

// テストの減りは、範囲のどれかのコミットの本文に、そのファイルの「Removed-test:」の行があれば通す（コミットのときと同じ決まり）
export function unexplainedRemovals(repo: Repo, messages: string[]): Problem[] {
  if (!repo.base) return [];
  return findRemovedTests(repo, repo.base).flatMap((removed) => {
    const missing = removed.files.filter((file) =>
      messages.every((message) => unexplainedRemovedTests(message, [file]).length > 0),
    );
    return missing.length
      ? [{ check: REMOVED_TEST, file: `${removed.dir}/`, message: removedTestMessage({ ...removed, files: missing }) }]
      : [];
  });
}

// 基点のブランチと比べて初めて出る問題を、1 つの検査（loosened-since-base）にまとめる。HEAD と比べても出るものは、もとの検査のまま止める。
// もとの検査が enforce でないものは、コミットのゲートでも止めていないので、もとの検査の名前のまま返す（その mode に従う）。
// 範囲のどれかのコミットの本文に、そのファイルの「Loosened:」の行があるものは通す（--no-verify で通した、決定記録つきの緩め）
export function sinceBase(
  atHead: Problem[],
  atBase: Problem[],
  base: string,
  modeOf: GateModes["modeOf"],
  messages: string[],
): Problem[] {
  const seen = new Set(atHead.map(formatProblem));
  const explained = new Set(messages.flatMap(explainedLoosenings));
  return atBase
    .filter((problem) => !seen.has(formatProblem(problem)))
    .flatMap((problem) => {
      if (modeOf(problem.check) !== "enforce") return [problem];
      if (explained.has(problem.file)) return [];
      return [
        {
          ...problem,
          check: LOOSENED_SINCE_BASE,
          message: `[${problem.check}] ${problem.message}（${base} からの変更で見つかった。コミットのゲートを通らずに入っている。決定記録を残した緩めなら、範囲のコミットの本文に「Loosened: ${problem.file} -- <理由と決定記録>」の行を書く）`,
        },
      ];
    });
}
