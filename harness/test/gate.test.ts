import { test } from "node:test";
import assert from "node:assert/strict";
import { checkGate, findRemovedTests } from "../src/checks/gate.ts";
import { memoryRepo } from "../src/repo.ts";

const checksOf = (now: Record<string, string>, base?: Record<string, string>) =>
  checkGate(memoryRepo(now, base)).map((p) => p.check);

const passing = `import { test } from "node:test";\ntest("a", () => {\n  assert.equal(1, 1);\n});\n`;

test("無条件にテストを飛ばす書き方を見つけ、条件つきの skip は通す", () => {
  const file = "tools/x/test/a.test.ts";
  assert.deepEqual(checksOf({ [file]: passing.replace("test(", "test.skip(") }), ["skipped-test"]);
  assert.deepEqual(checksOf({ [file]: passing.replace("test(", "test.only(") }), ["skipped-test"]);
  assert.deepEqual(checksOf({ [file]: passing.replace('"a", ', '"a", { skip: true }, ') }), ["skipped-test"]);
  assert.deepEqual(checksOf({ [file]: passing.replace('"a", ', '"a", { todo: "あとで" }, ') }), ["skipped-test"]);
  assert.deepEqual(checksOf({ [file]: passing.replace('"a", ', '"a", { skip: !installed && "無い" }, ') }), []);
  assert.deepEqual(checksOf({ [file]: `const text = "test.skip(";\n${passing}` }), [], "文字列の中は見ない");
});

test("パッケージをディレクトリごと消したときは、テストや tsconfig が減ったことを止めない", () => {
  const manifest = { "tools/x/package.json": `{"scripts":{"typecheck":"tsc --noEmit","test":"node --test"}}` };
  const base = {
    ...manifest,
    "tools/x/tsconfig.json": `{"compilerOptions":{"strict":true}}`,
    "tools/x/test/a.test.ts": passing,
    "tools/y/package.json": manifest["tools/x/package.json"],
  };
  assert.deepEqual(checksOf({ "tools/y/package.json": manifest["tools/x/package.json"] }, base), []);
  // package.json だけを消して、テストを残す消し方は、パッケージごとではない
  assert.ok(checksOf({ "tools/x/test/a.test.ts": passing }, base).includes("loosened-tsconfig"));
  // 中身を一部だけ消すのも通さない
  assert.deepEqual(checksOf({ ...manifest, "tools/y/package.json": manifest["tools/x/package.json"] }, base), [
    "removed-test",
    "loosened-tsconfig",
  ]);
});

test("eval/ の下の見本のテストは、パッケージのテストの件数に数えない", () => {
  const manifest = { "tools/x/package.json": `{"scripts":{"typecheck":"tsc --noEmit","test":"node --test"}}` };
  const base = { ...manifest, "tools/x/test/a.test.ts": passing, "tools/x/eval/fixture/lib/test/b.test.ts": passing };
  assert.deepEqual(checksOf({ ...manifest, "tools/x/test/a.test.ts": passing }, base), [], "見本を消しても止めない");
  // 本物のテストを eval/ に移して件数を隠す抜け道は、塞がる
  assert.deepEqual(
    checksOf({ ...manifest, "tools/x/eval/a.test.ts": passing }, { ...manifest, "tools/x/test/a.test.ts": passing }),
    ["removed-test"],
  );
});

test("check スクリプトを、共有の autodev check に替えるのは通し、無効化する書き方は止める", () => {
  const files = (check: string) => ({
    "package.json": JSON.stringify({ scripts: { check, typecheck: "tsc", test: "node --test" } }),
  });
  const base = files("node tools/harness/src/check.ts");
  assert.deepEqual(checksOf(files("autodev check"), base), []);
  assert.deepEqual(checksOf(files("autodev check --staged"), base), []);
  assert.ok(checksOf(files("echo skipped"), base).includes("neutered-script"), "別のものに替えるのは止める");
  assert.ok(checksOf(files("autodev check || true"), base).includes("neutered-script"), "失敗を無視する形は止める");
});

test("テストが基点より減ったら止め、パッケージの中での移動は通す", () => {
  const manifest = { "tools/x/package.json": `{"scripts":{"typecheck":"tsc --noEmit","test":"node --test"}}` };
  const base = { ...manifest, "tools/x/test/a.test.ts": passing, "tools/x/test/b.test.ts": passing };
  assert.deepEqual(checksOf({ ...manifest, "tools/x/test/a.test.ts": passing }, base), ["removed-test"]);
  assert.deepEqual(
    checksOf({ ...manifest, "tools/x/test/a.test.ts": passing, "tools/x/test/moved.test.ts": passing }, base),
    [],
  );
  assert.deepEqual(
    checksOf({ ...manifest, "tools/x/test/a.test.ts": passing + passing, "tools/x/test/b.test.ts": passing }, base),
    [],
  );
});

test("テストが減ったパッケージごとに、件数の減ったファイルを挙げる", () => {
  const manifest = { "tools/x/package.json": `{"scripts":{"typecheck":"tsc --noEmit","test":"node --test"}}` };
  const base = {
    ...manifest,
    "tools/x/test/a.test.ts": passing + passing,
    "tools/x/test/b.test.ts": passing,
    "tools/x/test/c.test.ts": passing,
  };
  const repo = memoryRepo({ ...manifest, "tools/x/test/a.test.ts": passing, "tools/x/test/c.test.ts": passing }, base);
  assert.deepEqual(findRemovedTests(repo, repo.base!), [
    { dir: "tools/x", before: 4, after: 2, files: ["tools/x/test/a.test.ts", "tools/x/test/b.test.ts"] },
  ]);
  const [problem] = checkGate(repo);
  assert.match(problem?.message ?? "", /tools\/x\/test\/a\.test\.ts、tools\/x\/test\/b\.test\.ts/);
  assert.match(problem?.message ?? "", /Removed-test: <ファイル> -- <理由>/, "通す書き方を案内する");
});

test("テストが対象のコードごと消えたときは減ったと数えず、コードを残してテストだけ消すのは止める", () => {
  const manifest = { "tools/x/package.json": `{"scripts":{"typecheck":"tsc --noEmit","test":"node --test"}}` };
  const base = {
    ...manifest,
    "tools/x/src/a.ts": "export const a = 1;\n",
    "tools/x/src/b.ts": "export const b = 1;\n",
    "tools/x/test/a.test.ts": passing,
    "tools/x/test/b.test.ts": passing,
  };
  const kept = { ...manifest, "tools/x/src/a.ts": "export const a = 1;\n", "tools/x/test/a.test.ts": passing };
  assert.deepEqual(checksOf(kept, base), [], "b のコードとテストを一緒に消した");
  assert.deepEqual(checksOf({ ...kept, "tools/x/src/b.ts": "export const b = 1;\n" }, base), ["removed-test"]);
});

test("スクリプトの中のファイルが、同じ名前のまま置き場所だけ変わるのは通し、無くなるのは止める", () => {
  const files = (script: string) => ({
    "package.json": JSON.stringify({ scripts: { check: "autodev check", typecheck: "tsc", test: script } }),
  });
  const base = files("node --import @a/v/register.js --test test/*.test.ts");
  assert.deepEqual(checksOf(files("node --import a/v/register.js --test test/*.test.ts"), base), []);
  assert.ok(checksOf(files("node --test test/*.test.ts"), base).includes("neutered-script"));
  assert.ok(checksOf(files("node --import a/v/other.js --test test/*.test.ts"), base).includes("neutered-script"));
});

test("アサーションの無いテストを見つける", () => {
  const file = "tools/x/test/a.test.ts";
  assert.deepEqual(checksOf({ [file]: `test("a", () => {\n  run();\n});\n` }), ["hollow-test"]);
  assert.deepEqual(checksOf({ [file]: `test("a", async () => {\n  await assert.rejects(run());\n});\n` }), []);
  assert.deepEqual(
    checksOf({ [file]: `const ok = /x/.test(name);\n${passing}` }),
    [],
    "正規表現の .test( はテストではない",
  );
});

test("tsconfig の検査を緩める変更を見つける", () => {
  const file = "tools/x/tsconfig.json";
  const strict = `{ "compilerOptions": { "strict": true, "noUncheckedIndexedAccess": true, "erasableSyntaxOnly": true, "verbatimModuleSyntax": true }, "include": ["src", "test"] }`;
  assert.deepEqual(checksOf({ [file]: strict }, { [file]: strict }), []);
  assert.deepEqual(checksOf({ [file]: strict.replace(`"strict": true`, `"strict": false`) }, { [file]: strict }), [
    "loosened-tsconfig",
  ]);
  assert.deepEqual(checksOf({ [file]: strict.replace(`"noUncheckedIndexedAccess": true, `, "") }, { [file]: strict }), [
    "loosened-tsconfig",
    "loosened-tsconfig",
  ]);
  assert.deepEqual(checksOf({ [file]: strict.replace(`["src", "test"]`, `["src"]`) }, { [file]: strict }), [
    "loosened-tsconfig",
  ]);
  assert.deepEqual(
    checksOf({ [file]: strict.replace(`"include"`, `"exclude": ["src/a.ts"], "include"`) }, { [file]: strict }),
    ["loosened-tsconfig"],
  );
  assert.deepEqual(
    checksOf({ [file]: `// コメントと末尾のカンマは許す\n${strict.replace(` }, "include"`, `, }, "include"`)}` }),
    [],
  );
});

test("検査のスクリプトを無意味にする変更を見つける", () => {
  const file = "tools/x/package.json";
  const manifest = (script: string) => `{"scripts":{"typecheck":"tsc --noEmit","test":${JSON.stringify(script)}}}`;
  const base = { [file]: manifest("node --test test/*.test.ts") };
  assert.deepEqual(checksOf(base, base), []);
  assert.deepEqual(checksOf({ [file]: manifest("node --test test/*.test.ts || true") }, base), ["neutered-script"]);
  assert.deepEqual(checksOf({ [file]: manifest("echo skip") }, base), ["neutered-script", "neutered-script"]);
  assert.deepEqual(checksOf({ [file]: manifest("node --test test/a.test.ts") }, base), ["neutered-script"]);
  assert.deepEqual(checksOf({ [file]: `{"scripts":{"typecheck":"tsc --noEmit"}}` }, base), ["neutered-script"]);
  assert.deepEqual(checksOf({ "package.json": `{"scripts":{"test":"pnpm --filter @repo/x test"}}` }), [
    "neutered-script",
  ]);
  const root = { "package.json": `{"scripts":{"lint":"oxlint"}}` };
  assert.deepEqual(checksOf({ "package.json": `{"scripts":{"lint":"oxlint || true"}}` }, root), ["neutered-script"]);
  assert.deepEqual(checksOf({ "package.json": `{"scripts":{}}` }, root), ["neutered-script"]);
});

test("型エラーを黙らせるコメントを見つける", () => {
  assert.deepEqual(checksOf({ "tools/x/src/a.ts": `// @ts-ignore\nconst a: number = "x";\n` }), [
    "suppressed-type-error",
    "unplugged-package",
  ]);
  assert.deepEqual(checksOf({ "spikes/y/a.ts": `const text = "// @ts-ignore";\n` }), [], "文字列の中は見ない");
});

test("lint の設定を緩める変更を見つける", () => {
  const file = ".oxlintrc.json";
  const config = (extra = "") =>
    `{ "options": { "typeAware": true }, "categories": { "correctness": "error" }, "rules": { "no-unused-vars": ["error", {}], "typescript/no-floating-promises": "error" }, "overrides": [{ "files": ["**/test/**"], "rules": { "typescript/no-floating-promises": "off" } }], "ignorePatterns": ["spikes/**"]${extra} }`;
  const base = { [file]: config() };
  assert.deepEqual(checksOf(base, base), []);
  assert.deepEqual(
    checksOf(
      {
        [file]: config().replace(
          `"typescript/no-floating-promises": "error"`,
          `"typescript/no-floating-promises": "warn"`,
        ),
      },
      base,
    ),
    ["loosened-lint-config"],
  );
  assert.deepEqual(checksOf({ [file]: config().replace(`["error", {}]`, `"off"`) }, base), ["loosened-lint-config"]);
  assert.deepEqual(checksOf({ [file]: config().replace(`"correctness": "error"`, `"correctness": "warn"`) }, base), [
    "loosened-lint-config",
  ]);
  assert.deepEqual(
    checksOf(
      { [file]: config().replace(`"rules": { "no-unused-vars"`, `"rules": { "no-debugger": "off", "no-unused-vars"`) },
      base,
    ),
    ["loosened-lint-config"],
  );
  assert.deepEqual(checksOf({ [file]: config().replace(`["spikes/**"]`, `["spikes/**", "tools/**"]`) }, base), [
    "loosened-lint-config",
  ]);
  assert.deepEqual(checksOf({ [file]: config().replace(`"typeAware": true`, `"typeAware": false`) }, base), [
    "loosened-lint-config",
  ]);
  assert.deepEqual(checksOf({}, base), ["loosened-lint-config"]);
  assert.deepEqual(
    checksOf(
      {
        [file]: config().replace(
          `"typescript/no-floating-promises": "off"`,
          `"typescript/no-floating-promises": "off", "no-unused-vars": "off"`,
        ),
      },
      base,
    ),
    ["loosened-lint-config"],
    "全体で有効なルールを、overrides で切る",
  );
  assert.deepEqual(
    checksOf(
      {
        [file]: config().replace(
          `"typescript/no-floating-promises": "off"`,
          `"typescript/no-floating-promises": "off", "no-debugger": "off"`,
        ),
      },
      base,
    ),
    ["loosened-lint-config"],
    "カテゴリで有効なだけのルールを、overrides で切る",
  );
  assert.deepEqual(
    checksOf(
      {
        [file]: config()
          .replace(`"rules": { "no-unused-vars"`, `"rules": { "no-empty-function": "error", "no-unused-vars"`)
          .replace(
            `"typescript/no-floating-promises": "off"`,
            `"typescript/no-floating-promises": "off", "no-empty-function": "off"`,
          ),
      },
      base,
    ),
    [],
    "同じ変更で足したルールを、overrides で切るのは通す",
  );
  assert.deepEqual(
    checksOf(
      { [file]: `// コメントは許す\n${config().replace(`"no-unused-vars"`, `"eqeqeq": "error", "no-unused-vars"`)}` },
      base,
    ),
    [],
    "強める変更は通す",
  );
});

test("lint を黙らせるコメントは、行ごとで理由があるものだけを通す", () => {
  const code = (comment: string) => `${comment}\nexport const a = 1;\n`;
  const checks = (comment: string) => checksOf({ "spikes/y/a.ts": code(comment) });
  assert.deepEqual(checks("/* oxlint-disable */"), ["suppressed-lint"]);
  assert.deepEqual(checks("// eslint-disable no-console"), ["suppressed-lint"]);
  assert.deepEqual(checks("// oxlint-disable-next-line no-console"), ["suppressed-lint"]);
  assert.deepEqual(checks("// oxlint-disable-next-line no-console -- CLI の出力として使う"), []);
  assert.deepEqual(checksOf({ "spikes/y/a.ts": `const text = "// oxlint-disable";\n` }), [], "文字列の中は見ない");
});

test("パッケージが検査から外れる変更を見つける", () => {
  const workspace = `packages:\n  - "tools/*"\n  - "spikes/*"\n`;
  const files = {
    "pnpm-workspace.yaml": workspace,
    "tools/x/package.json": `{"scripts":{"typecheck":"tsc --noEmit"}}`,
    "tools/x/src/a.ts": "export {};\n",
  };
  assert.deepEqual(checksOf(files, files), []);
  assert.deepEqual(checksOf({ ...files, "pnpm-workspace.yaml": `packages:\n  - "spikes/*"\n` }, files), [
    "unplugged-package",
    "unplugged-package",
  ]);
  assert.deepEqual(checksOf({ ...files, "tools/x/package.json": `{"scripts":{}}` }), ["unplugged-package"]);
  const { "tools/x/package.json": _removed, ...withoutManifest } = files;
  assert.deepEqual(checksOf(withoutManifest), ["unplugged-package"]);
});

test("tsc を bun check に替えるのは通し、型検査が動かない書き方は止める", () => {
  const file = "tools/x/package.json";
  const manifest = (typecheck: string, extra = "") =>
    `{"scripts":{"typecheck":${JSON.stringify(typecheck)},"test":"node --test"${extra}}}`;
  const base = { [file]: manifest("tsc --noEmit") };
  assert.deepEqual(checksOf({ [file]: manifest("bun check") }, base), []);
  assert.deepEqual(checksOf({ [file]: manifest("bun check --no-script") }, base), []);
  assert.deepEqual(checksOf({ [file]: manifest("bun check --no-script && pnpm -r typecheck") }, base), []);
  assert.deepEqual(checksOf({ [file]: manifest("tsc --noEmit") }, { [file]: manifest("bun check --no-script") }), []);
  assert.deepEqual(checksOf({ [file]: manifest("bun check || true") }, base), ["neutered-script"]);
  assert.deepEqual(checksOf({ [file]: manifest("bun check --noCheck") }, base), ["neutered-script"]);
  // check スクリプトのあるパッケージで --no-script を付けないと、bun check は型検査をせず check スクリプトを動かす
  const withCheck = `,"check":"node src/check.ts"`;
  assert.deepEqual(
    checksOf({ [file]: manifest("bun check", withCheck) }, { [file]: manifest("tsc --noEmit", withCheck) }),
    ["neutered-script"],
  );
  assert.deepEqual(
    checksOf({ [file]: manifest("bun check --no-script", withCheck) }, { [file]: manifest("tsc --noEmit", withCheck) }),
    [],
  );
});

test("ルートの typecheck を bun check . 1 回に替えるのは、各パッケージの typecheck を覆うときだけ通す", () => {
  const root = (typecheck: string) => `{"scripts":{"typecheck":${JSON.stringify(typecheck)},"check":"autodev check"}}`;
  const pkg = (typecheck: string) => `{"scripts":{"typecheck":${JSON.stringify(typecheck)}}}`;
  const tsconfig = JSON.stringify({
    compilerOptions: {
      strict: true,
      noUncheckedIndexedAccess: true,
      erasableSyntaxOnly: true,
      verbatimModuleSyntax: true,
    },
  });
  const packages = {
    "apps/web/package.json": pkg("bun check"),
    "apps/web/tsconfig.json": tsconfig,
    "tools/x/package.json": pkg("tsc --noEmit"),
    "tools/x/tsconfig.json": tsconfig,
  };
  const base = { ...packages, "package.json": root("pnpm -r typecheck") };
  assert.deepEqual(checksOf({ ...packages, "package.json": root("bun check --no-script .") }, base), []);
  assert.deepEqual(
    checksOf({ ...packages, "package.json": root("bun check .") }, base),
    ["neutered-script"],
    "check スクリプトのあるルートで --no-script が無い",
  );
  assert.deepEqual(
    checksOf({ ...packages, "package.json": root("bun check --no-script apps") }, base),
    ["neutered-script"],
    "一部のディレクトリだけを検査する",
  );
  const custom = { ...packages, "tools/x/package.json": pkg("tsc --noEmit -p tsconfig.build.json") };
  assert.deepEqual(
    checksOf(
      { ...custom, "package.json": root("bun check --no-script .") },
      { ...custom, "package.json": root("pnpm -r typecheck") },
    ),
    ["neutered-script"],
    "ルートの bun check が覆わない typecheck を持つパッケージがある",
  );
  const { "tools/x/tsconfig.json": _removed, ...withoutTsconfig } = packages;
  assert.deepEqual(
    checksOf(
      { ...withoutTsconfig, "package.json": root("bun check --no-script .") },
      { ...withoutTsconfig, "package.json": root("pnpm -r typecheck") },
    ),
    ["neutered-script"],
    "tsconfig.json の無いパッケージは、ルートの bun check が見つけない",
  );
  const withExtra = { ...packages, "package.json": root("pnpm -r typecheck && tsc -p tools/extra") };
  assert.deepEqual(
    checksOf({ ...packages, "package.json": root("bun check --no-script .") }, withExtra),
    ["neutered-script"],
    "pnpm -r typecheck のほかに消えたものがある",
  );
});

test("lint の設定で新しく off にするルールは、同じ行か直前の行に // で理由があれば通す", () => {
  const file = ".oxlintrc.json";
  const lines = (rule: string) =>
    `{\n  "categories": { "correctness": "error" },\n  "rules": {\n    "no-unused-vars": "error"${rule}\n  }\n}\n`;
  const base = { [file]: lines("") };
  const off = `,\n    "no-debugger": "off"`;
  assert.deepEqual(checksOf({ [file]: lines(off) }, base), ["loosened-lint-config"], "理由が無い");
  assert.deepEqual(checksOf({ [file]: lines(`${off} //`) }, base), ["loosened-lint-config"], "中身の無いコメント");
  assert.deepEqual(checksOf({ [file]: lines(`${off} // 生成物で使う`) }, base), []);
  assert.deepEqual(checksOf({ [file]: lines(`,\n    // 生成物で使う${off.slice(1)}`) }, base), [], "直前の行");
  assert.deepEqual(
    checksOf({ [file]: lines(`${off}, // 理由\n    "no-empty": "off"`) }, base),
    ["loosened-lint-config"],
    "片方だけ理由がある",
  );
  // 理由があっても、基点で error だったルールを off にするのは緩め
  assert.deepEqual(
    checksOf({ [file]: lines("").replace(`"no-unused-vars": "error"`, `"no-unused-vars": "off" // 理由`) }, base),
    ["loosened-lint-config"],
  );
  const scoped = `,\n    "typescript/no-explicit-any": "off"`;
  assert.deepEqual(checksOf({ [file]: lines(scoped) }, base), ["loosened-lint-config"], "名前に / がある");
  assert.deepEqual(checksOf({ [file]: lines(`${scoped} // 理由`) }, base), []);
  const block = `,\n    // 生成物で使う\n    "no-debugger": "off",\n    "no-empty": "off"`;
  assert.deepEqual(checksOf({ [file]: lines(block) }, base), [], "続けて並ぶ off に、上の 1 つのコメントがかかる");
  assert.deepEqual(
    checksOf({ [file]: lines(`${block},\n    "no-eval": "error",\n    "no-var": "off"`) }, base),
    ["loosened-lint-config"],
    "間に別の行が入ったら、そこで切れる",
  );
  // 基点にあった off は、そのまま通す
  assert.deepEqual(checksOf({ [file]: lines(off) }, { [file]: lines(off) }), []);
});
