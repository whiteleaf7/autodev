// 評価を緩める変更を見つける。ここが緩むと、ゲートを通ったことの意味がなくなる。
// 基点（HEAD）と比べて、テストや検査が減っていないかも見る。

import { isTestFile, packageDirs, parseJson, parseJsonc, type Problem, type Repo, type Tree } from "../repo.ts";
import { lineOf, matchingClose, scan } from "../source.ts";

const SKIP_CALL = /\b(test|it|describe|suite|t|ctx|context)\s*\.\s*(skip|only|todo)\b/g;
// 第 2 引数のオプションで、無条件に飛ばす形（true か理由の文字列）。code では文字列の中身が空白になっている。
// 「Chrome が無ければ飛ばす」のような条件つきの式は、環境の違いを吸収するためのものなので通す
const SKIP_OPTION =
  /\b(test|it|describe|suite)\s*\(\s*["'`]\s*["'`]\s*,\s*\{[^{}]*\b(skip|only|todo)\s*:\s*(true\b|["'`])/g;
// 「.test(」（正規表現のメソッド）を数えないよう、前に . や識別子が続くものは除く
const TEST_CASE = /(?<![.\w$])(test|it)\s*\(/g;
const ASSERTION = /\bassert\b|\bexpect\s*\(/;
const SUPPRESSION = /@ts-(ignore|expect-error|nocheck)\b/g;
// 行ごとに外すのは、理由（-- のあと）があれば通す。ファイルごと外すのは通さない
const LINT_SUPPRESSION = /\b(?:oxlint|eslint)-disable(-next-line|-line)?\b([^\n]*)/g;
const CODE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

const STRICT_FLAGS = [
  "strict",
  "noImplicitAny",
  "strictNullChecks",
  "strictFunctionTypes",
  "strictBindCallApply",
  "strictPropertyInitialization",
  "noImplicitThis",
  "useUnknownInCatchVariables",
  "alwaysStrict",
  "noUncheckedIndexedAccess",
  "noImplicitReturns",
  "noFallthroughCasesInSwitch",
  "noImplicitOverride",
  "noPropertyAccessFromIndexSignature",
  "exactOptionalPropertyTypes",
  "noUnusedLocals",
  "noUnusedParameters",
  "erasableSyntaxOnly",
  "verbatimModuleSyntax",
  "checkJs",
  "isolatedModules",
];
const REQUIRED_FLAGS = ["strict", "noUncheckedIndexedAccess", "erasableSyntaxOnly", "verbatimModuleSyntax"];
// true にすると検査が緩むもの
const LOOSENING_FLAGS = ["noCheck", "allowUnreachableCode", "allowUnusedLabels", "noStrictGenericChecks"];

const GATE_SCRIPTS = ["typecheck", "test", "lint", "check"];
const LINT_CONFIG = ".oxlintrc.json";
const SEVERITY: Record<string, number> = { off: 0, allow: 0, warn: 1, error: 2, deny: 2 };
const NEUTERED = [
  /\|\|/, // 失敗を無視する
  /^\s*(true|:|exit\b.*|echo\b.*)\s*$/, // 何もしない
  /[;&]\s*(true|exit\s+0)\s*$/,
  /--noCheck|--test-only|--test-(skip|name)-pattern/,
];

// bun check は、tsc --noEmit と同じ型検査（同じエラーを出す）。書き換えで tsc が消えたと数えないよう、同じ形にそろえて比べる
const normalizeScript = (script: string) =>
  script.replace(/\bbun check\b/g, "tsc --noEmit").replace(/(^|\s)--no-script(?=\s|$)/g, "");
// package.json に check スクリプトがあると、bun check は型検査をせず、そちらを動かす。--no-script で避ける
const BUN_CHECK = /\bbun check\b/;
const NO_SCRIPT = /(^|\s)--no-script(\s|=|$)/;

const isProductPath = (path: string) => /^(tools|apps|packages)\//.test(path);

function testCases(text: string | null): number {
  return text === null ? 0 : (scan(text).code.match(TEST_CASE) ?? []).length;
}

function skippedTests(repo: Repo): Problem[] {
  return repo.files.filter(isTestFile).flatMap((file) => {
    const { code } = scan(repo.read(file) ?? "");
    return [...code.matchAll(SKIP_CALL), ...code.matchAll(SKIP_OPTION)].map((m) => ({
      check: "skipped-test",
      file,
      line: lineOf(code, m.index),
      message: "テストを飛ばしている・絞っている（skip / only / todo）。直してから通す",
    }));
  });
}

// パッケージをディレクトリごと消したときは、対象のコードごと消したので、テストや tsconfig が減ったことを止めない。
// package.json だけ消して中身を残すような消し方は、ディレクトリにファイルが残るので止める
const removedWhole = (repo: Repo, dir: string) => dir !== "" && !repo.files.some((f) => f.startsWith(`${dir}/`));

// `test/name.test.ts` や `name.test.ts` が確かめる、`src/name.ts` や `name.ts`
const targetsOf = (testFile: string) => {
  const name = testFile.replace(/\.test\.[^./]+$/, "");
  const sibling = name.replace(/\/test\/([^/]+)$/, "/src/$1");
  return [name, sibling].flatMap((base) => [".ts", ".tsx", ".mts", ".js", ".mjs"].map((ext) => base + ext));
};

// テストが対象のコードごと無くなった（コードが別のリポジトリへ移った）ときは、減ったと数えない
const removedWithTarget = (repo: Repo, base: Tree, file: string) =>
  !repo.files.includes(file) &&
  targetsOf(file).some((target) => base.files.includes(target)) &&
  targetsOf(file).every((target) => !repo.files.includes(target));

export const REMOVED_TEST = "removed-test";

// テストが基点より減ったパッケージと、その中で件数が減ったテストのファイル
export type RemovedTests = { dir: string; before: number; after: number; files: string[] };

export function findRemovedTests(repo: Repo, base: Tree): RemovedTests[] {
  // eval/ の下は、評価のシナリオと、その見本のコード（見本のテストはパッケージの test では走らない）なので、数えない
  const counted = (tree: Tree, dir: string) =>
    tree.files.filter(
      (f) =>
        isTestFile(f) &&
        f.startsWith(`${dir}/`) &&
        !f.startsWith(`${dir}/eval/`) &&
        (tree === repo || !removedWithTarget(repo, base, f)),
    );
  const count = (tree: Tree, dir: string) => counted(tree, dir).reduce((n, f) => n + testCases(tree.read(f)), 0);
  return packageDirs(base)
    .filter((dir) => dir && !removedWhole(repo, dir))
    .flatMap((dir) => {
      const before = count(base, dir);
      const after = count(repo, dir);
      if (after >= before) return [];
      const files = counted(base, dir).filter((f) => testCases(repo.read(f)) < testCases(base.read(f)));
      return [{ dir, before, after, files }];
    });
}

export const removedTestMessage = ({ before, after, files }: RemovedTests) =>
  `テストが ${before} 件から ${after} 件に減った（${files.join("、")}）。対象のコードごと消すとき以外は、テストを消さない。` +
  "不安定で原因を直せないテストを消すときは、コミットの本文に、消したファイルごとに「Removed-test: <ファイル> -- <理由>」の行を書く（コミットのときに確かめる）";

const removedTests = (repo: Repo, base: Tree): Problem[] =>
  findRemovedTests(repo, base).map((removed) => ({
    check: REMOVED_TEST,
    file: `${removed.dir}/`,
    message: removedTestMessage(removed),
  }));

function hollowTests(repo: Repo): Problem[] {
  return repo.files.filter(isTestFile).flatMap((file) => {
    const { code } = scan(repo.read(file) ?? "");
    return [...code.matchAll(TEST_CASE)].flatMap((m) => {
      const open = m.index + m[0].length - 1;
      const close = matchingClose(code, open);
      if (close < 0 || ASSERTION.test(code.slice(open, close))) return [];
      return [
        {
          check: "hollow-test",
          file,
          line: lineOf(code, m.index),
          message: "アサーションが無いテスト。何を確かめるのかを assert で書く",
        },
      ];
    });
  });
}

type TsConfig = { compilerOptions: Record<string, unknown>; include: string[]; exclude: string[] };

function parseTsConfig(text: string | null): TsConfig | null {
  const json = parseJsonc(text);
  if (typeof json !== "object" || json === null) return null;
  const { compilerOptions, include, exclude } = json as Record<string, unknown>;
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  return {
    compilerOptions:
      typeof compilerOptions === "object" && compilerOptions !== null
        ? (compilerOptions as Record<string, unknown>)
        : {},
    include: strings(include),
    exclude: strings(exclude),
  };
}

function tsconfigs(repo: Repo): Problem[] {
  const isTsConfig = (f: string) => /(^|\/)tsconfig[^/]*\.json$/.test(f);
  const problems: Problem[] = [];
  const add = (file: string, message: string) => problems.push({ check: "loosened-tsconfig", file, message });
  for (const file of repo.base?.files.filter(isTsConfig) ?? []) {
    if (!repo.files.includes(file) && !removedWhole(repo, file.slice(0, Math.max(0, file.lastIndexOf("/")))))
      add(file, "tsconfig が消えている");
  }
  for (const file of repo.files.filter(isTsConfig)) {
    const now = parseTsConfig(repo.read(file));
    if (!now) {
      add(file, "tsconfig が読めない");
      continue;
    }
    const before = parseTsConfig(repo.base?.read(file) ?? null);
    for (const flag of STRICT_FLAGS) {
      if (now.compilerOptions[flag] === false) add(file, `${flag} を false にしている`);
      else if (before?.compilerOptions[flag] === true && now.compilerOptions[flag] !== true)
        add(file, `${flag} を外している`);
    }
    for (const flag of LOOSENING_FLAGS) if (now.compilerOptions[flag] === true) add(file, `${flag} で検査を緩めている`);
    if (isProductPath(file)) {
      for (const flag of REQUIRED_FLAGS)
        if (now.compilerOptions[flag] === undefined) add(file, `${flag} が無い（true にする）`);
    }
    for (const entry of before?.include ?? [])
      if (!now.include.includes(entry)) add(file, `検査の対象（include）から ${entry} を外している`);
    for (const entry of now.exclude)
      if (!before?.exclude.includes(entry)) add(file, `${entry} を検査の対象から外している（exclude）`);
  }
  return problems;
}

function scriptsOf(tree: Tree | null, file: string): Record<string, string> {
  const json = parseJson(tree?.read(file) ?? null);
  const section = typeof json === "object" && json !== null ? (json as Record<string, unknown>).scripts : null;
  if (typeof section !== "object" || section === null) return {};
  return Object.fromEntries(Object.entries(section).filter((e): e is [string, string] => typeof e[1] === "string"));
}

const RECURSIVE_TYPECHECK_TOKENS = new Set(["pnpm", "-r", "--recursive", "run", "typecheck"]);
const ROOT_BUN_CHECK = /^\s*bun check(\s+--no-script)?\s+\.\s*$/;

// ルートの bun check . は、追跡されるディレクトリの tsconfig.json をすべて見つけて、それぞれの include どおりに検査する。
// 各パッケージの typecheck が、自分の tsconfig.json をそのまま検査するだけなら、ルートの 1 回はその合計を覆う
function rootBunCheckCoversPackages(repo: Repo): boolean {
  const packages = packageDirs(repo)
    .filter(Boolean)
    .map((dir) => ({ dir, typecheck: scriptsOf(repo, `${dir}/package.json`).typecheck }))
    .filter((p): p is { dir: string; typecheck: string } => p.typecheck !== undefined);
  return (
    packages.length > 0 &&
    packages.every(
      ({ dir, typecheck }) =>
        normalizeScript(typecheck).trim() === "tsc --noEmit" && repo.files.includes(`${dir}/tsconfig.json`),
    )
  );
}

function scripts(repo: Repo): Problem[] {
  const problems: Problem[] = [];
  for (const dir of packageDirs(repo)) {
    const file = dir ? `${dir}/package.json` : "package.json";
    const now = scriptsOf(repo, file);
    const before = scriptsOf(repo.base, file);
    const add = (message: string) => problems.push({ check: "neutered-script", file, message });
    for (const name of GATE_SCRIPTS) {
      const script = now[name];
      if (script === undefined) {
        if (before[name] !== undefined) add(`スクリプト ${name} が消えている`);
        continue;
      }
      if (NEUTERED.some((pattern) => pattern.test(script)))
        add(`スクリプト ${name} が、何もしない・失敗を無視する形になっている`);
      if (!dir && /(^|\s)(--filter|-F)(\s|=)/.test(script))
        add(`スクリプト ${name} が、一部のパッケージだけに絞っている`);
      // ゲート本体の呼び出しを、共有の autodev コマンドに替えるのは、緩めではない（検査の中身は autodev が持つ）。無効化する書き方は、上の NEUTERED が止める
      if (name === "check" && /(^|\s)autodev check(\s|$)/.test(script)) continue;
      if (name !== "check" && now.check !== undefined && BUN_CHECK.test(script) && !NO_SCRIPT.test(script))
        add(`スクリプト ${name} の bun check に --no-script が無い（check スクリプトを動かすだけで、型検査をしない）`);
      const tokens = normalizeScript(script).split(/\s+/);
      // 同じ名前のファイルへ、置き場所だけが変わったもの（依存の名前の付け替えなど）は、消えたと数えない
      const basename = (token: string) => token.slice(token.lastIndexOf("/") + 1);
      const moved = (token: string) =>
        token.includes("/") && tokens.some((t) => t.includes("/") && basename(t) === basename(token));
      const dropped = normalizeScript(before[name] ?? "")
        .split(/\s+/)
        .filter((token) => token && !tokens.includes(token) && !moved(token));
      const replacedByRootBunCheck =
        !dir &&
        name === "typecheck" &&
        ROOT_BUN_CHECK.test(script) &&
        dropped.every((token) => RECURSIVE_TYPECHECK_TOKENS.has(token)) &&
        rootBunCheckCoversPackages(repo);
      if (dropped.length && !replacedByRootBunCheck) add(`スクリプト ${name} から ${dropped.join(" ")} が消えている`);
    }
  }
  return problems;
}

type LintLevel = { scope: string; name: string; level: number };
type LintConfig = { levels: LintLevel[]; ignores: string[]; typeAware: boolean };

const severityOf = (value: unknown): number => {
  const level: unknown = Array.isArray(value) ? (value as unknown[])[0] : value;
  return typeof level === "number" ? level : (SEVERITY[String(level)] ?? 0);
};

const objectOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

// カテゴリ・ルール・overrides のルールを、「どこの何か」ごとの重さに広げる
function parseLintConfig(text: string | null): LintConfig | null {
  const json = parseJsonc(text);
  if (typeof json !== "object" || json === null) return null;
  const { categories, rules, overrides, ignorePatterns, options } = json as Record<string, unknown>;
  const levels: LintLevel[] = [];
  for (const [name, level] of Object.entries(objectOf(categories)))
    levels.push({ scope: "categories", name, level: severityOf(level) });
  for (const [name, level] of Object.entries(objectOf(rules)))
    levels.push({ scope: "rules", name, level: severityOf(level) });
  for (const override of Array.isArray(overrides) ? overrides : []) {
    const { files, rules: overrideRules } = objectOf(override);
    const scope = Array.isArray(files) ? files.join(", ") : "?";
    for (const [name, level] of Object.entries(objectOf(overrideRules)))
      levels.push({ scope, name, level: severityOf(level) });
  }
  const ignores = Array.isArray(ignorePatterns) ? ignorePatterns.filter((p): p is string => typeof p === "string") : [];
  return { levels, ignores, typeAware: objectOf(options).typeAware === true };
}

const labelOf = ({ scope, name }: LintLevel) =>
  scope === "categories" ? `カテゴリ ${name}` : scope === "rules" ? `ルール ${name}` : `${scope} のルール ${name}`;

// off にした行に、// で理由が書いてあるか。インラインの oxlint-disable に理由を求めるのと同じ
function hasReason(text: string, name: string): boolean {
  const lines = text.split("\n");
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const key = new RegExp(String.raw`"${escaped}"\s*:\s*"(off|allow)"`);
  const offLines = lines.flatMap((line, i) => (key.test(line) ? [i] : []));
  const anyOff = /"[^"]+"\s*:\s*"(off|allow)"/;
  // 同じ行の後ろか、上のコメントだけの行。続けて off が並ぶときは、その上の 1 つのコメントが全部にかかる
  const commented = (i: number): boolean => {
    if (/\/\/\s*\S/.test(lines[i]?.slice(lines[i].search(key)) ?? "")) return true;
    for (let j = i - 1; j >= 0; j--) {
      if (/^\s*\/\/\s*\S/.test(lines[j] ?? "")) return true;
      if (!anyOff.test(lines[j] ?? "")) return false;
    }
    return false;
  };
  return offLines.length > 0 && offLines.every(commented);
}

function lintConfig(repo: Repo): Problem[] {
  const before = parseLintConfig(repo.base?.read(LINT_CONFIG) ?? null);
  if (!before) return [];
  const problems: Problem[] = [];
  const add = (message: string) => problems.push({ check: "loosened-lint-config", file: LINT_CONFIG, message });
  const now = parseLintConfig(repo.read(LINT_CONFIG));
  if (!now) {
    add("lint の設定が消えたか、読めない");
    return problems;
  }
  const levelIn = (levels: LintLevel[], scope: string, name: string) =>
    levels.find((l) => l.scope === scope && l.name === name)?.level;
  for (const entry of before.levels)
    if ((levelIn(now.levels, entry.scope, entry.name) ?? 0) < entry.level)
      add(`${labelOf(entry)} を緩めている・外している`);
  // overrides で新しく切るのを通すのは、同じ変更で全体に足したルールだけ。
  // カテゴリで有効なだけのルールは rules に名前が無いので、名前で「基点で有効だったか」は決められない
  const addedNow = (name: string) =>
    (levelIn(before.levels, "rules", name) ?? 0) === 0 && (levelIn(now.levels, "rules", name) ?? 0) > 0;
  for (const entry of now.levels) {
    if (entry.level > 0 || levelIn(before.levels, entry.scope, entry.name) !== undefined) continue;
    const isOverride = entry.scope !== "categories" && entry.scope !== "rules";
    if ((!isOverride || !addedNow(entry.name)) && !hasReason(repo.read(LINT_CONFIG) ?? "", entry.name))
      add(`${labelOf(entry)} を off にしている（意図して外すなら、同じ行の後ろか、上の行に // で理由を書く）`);
  }
  for (const pattern of now.ignores)
    if (!before.ignores.includes(pattern)) add(`${pattern} を lint の対象から外している（ignorePatterns）`);
  if (before.typeAware && !now.typeAware) add("型情報を使うルール（typeAware）を止めている");
  return problems;
}

function lintSuppressions(repo: Repo): Problem[] {
  return repo.files
    .filter((f) => CODE_FILE.test(f))
    .flatMap((file) => {
      const { comments } = scan(repo.read(file) ?? "");
      return [...comments.matchAll(LINT_SUPPRESSION)]
        .filter((m) => !m[1] || !/\s--\s*\S/.test(m[2] ?? ""))
        .map((m) => ({
          check: "suppressed-lint",
          file,
          line: lineOf(comments, m.index),
          message: m[1]
            ? "lint を理由なしで外している。直すか、`-- 理由` を書き足す"
            : "lint をファイルごと外している。行ごとに、理由（`-- 理由`）を付けて外す",
        }));
    });
}

function suppressions(repo: Repo): Problem[] {
  return repo.files
    .filter((f) => CODE_FILE.test(f))
    .flatMap((file) => {
      const { comments } = scan(repo.read(file) ?? "");
      return [...comments.matchAll(SUPPRESSION)].map((m) => ({
        check: "suppressed-type-error",
        file,
        line: lineOf(comments, m.index),
        message: `型エラーを @ts-${m[1]} で黙らせている。型を直す`,
      }));
    });
}

function workspaceGlobs(text: string | null): string[] {
  const lines = (text ?? "").split("\n");
  const start = lines.findIndex((line) => /^packages:\s*$/.test(line));
  if (start < 0) return [];
  const globs: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const item = /^\s+-\s*["']?([^"'\s#]+)["']?/.exec(line);
    if (item) globs.push(item[1]!);
    else if (/^\S/.test(line)) break;
  }
  return globs;
}

const inWorkspace = (dir: string, globs: string[]) =>
  globs.some(
    (glob) =>
      glob === dir ||
      (glob.endsWith("/*") && dir.startsWith(glob.slice(0, -1)) && !dir.slice(glob.length - 1).includes("/")),
  );

function workspace(repo: Repo): Problem[] {
  const file = "pnpm-workspace.yaml";
  const problems: Problem[] = [];
  const add = (path: string, message: string) => problems.push({ check: "unplugged-package", file: path, message });
  const globs = workspaceGlobs(repo.read(file));
  const before = workspaceGlobs(repo.base?.read(file) ?? null);
  for (const glob of before)
    if (!globs.includes(glob)) add(file, `workspace から ${glob} が外れている（そのパッケージの検査が走らなくなる）`);
  for (const glob of globs)
    if (glob.startsWith("!") && !before.includes(glob)) add(file, `${glob} でパッケージを workspace から外している`);

  // ソースを持つパッケージは、workspace に入っていて、検査のスクリプトを持つ
  const roots = new Set(
    repo.files
      .map((f) => /^((?:tools|apps|packages)\/[^/]+)\/src\/.+\.tsx?$/.exec(f)?.[1])
      .filter((r): r is string => Boolean(r)),
  );
  for (const root of roots) {
    const manifest = `${root}/package.json`;
    if (!repo.files.includes(manifest)) {
      add(manifest, "ソースがあるのに package.json が無い（検査が走らない）");
      continue;
    }
    if (globs.length && !inWorkspace(root, globs)) add(manifest, "workspace に入っていない（検査が走らない）");
    const own = scriptsOf(repo, manifest);
    if (!own.typecheck) add(manifest, "typecheck スクリプトが無い");
    if (!own.test && repo.files.some((f) => f.startsWith(`${root}/`) && isTestFile(f)))
      add(manifest, "テストがあるのに test スクリプトが無い");
  }
  return problems;
}

export function checkGate(repo: Repo): Problem[] {
  return [
    ...skippedTests(repo),
    ...(repo.base ? removedTests(repo, repo.base) : []),
    ...hollowTests(repo),
    ...tsconfigs(repo),
    ...scripts(repo),
    ...suppressions(repo),
    ...lintConfig(repo),
    ...lintSuppressions(repo),
    ...workspace(repo),
  ];
}
