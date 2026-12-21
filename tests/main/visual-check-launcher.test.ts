import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const launcherPath = fileURLToPath(
  new URL("../../scripts/start-withmate-visual-check.ps1", import.meta.url),
);
const harnessPath = fileURLToPath(
  new URL("../fixtures/visual-check-launcher.ps1", import.meta.url),
);
const windowsOnly = { skip: process.platform !== "win32" };

/** 起動ハーネスが返す処理順、起動引数と成功・失敗の観測結果。 */
type LaunchReport = {
  result: { DataMode: string; Ready?: boolean; UserDataPath: string } | null;
  error: string | null;
  events: string[];
  callerUserDataPath: string;
  launch: {
    arguments: string[];
    userDataPath: string;
    workingDirectory: string;
  } | null;
};

// @test-value v2
// kind = "contract"
// claim = "明示したbrowser inspectionだけをloopback指定で分離アプリへ渡し、通常起動のuserDataとmarkerを維持する"
// oracle = { type = "contract", ref = "README.md#分離したvisual-check" }
// fault = "検証用debug指定で通常版のuserDataを使うか、port指定を落とすか、loopback指定を欠く"
// observable = "launcherがStart-Processへ渡す引数とuserDataPath"
// observation_boundary = "public-boundary"
// scope = "visual-check launcherの明示RemoteDebuggingPort起動"
// lifecycle = "permanent"
// impact = "実rendererの確認を分離環境内で行い、通常起動にdebug引数を持ち込まない"
// distinction = "PowerShellの引数組立てはTypeScriptやrenderer testでは検査できない。実OSプロセスを起動せず既存fixtureで境界を確認する"
// @end-test-value
/** 明示的な検査ポートをループバックへ限定し、検証データと検証フラグを同じ起動へ渡す。 */
test(
  "visual-check enables explicit loopback browser inspection in its isolated launch",
  windowsOnly,
  async () => {
    const fixture = await createFixture();
    try {
      await mkdir(fixture.target);
      const report = await fixture.run("Reuse", "-RemoteDebuggingPort", "0");
      assert.equal(report.error, null);
      assert.equal(report.launch?.userDataPath, fixture.target);
      assert.deepEqual(report.launch?.arguments, [
        path.join(
          fixture.repository,
          "dist-electron",
          "src-electron",
          "main.js",
        ),
        "--withmate-visual-check",
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=0",
      ]);
    } finally {
      await fixture.dispose();
    }
  },
);

/** 本体のデータや起動を使わずに検証できるよう、一時領域へ偽の作業ツリーと保存先を作る。 */
async function createFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "withmate-visual-check-"));
  const repository = path.join(root, "worktree with spaces");
  const dataRoot = path.join(root, "appdata");
  const target = path.join(dataRoot, "WithMate-visual-check");
  const source = path.join(dataRoot, "WithMate");
  const redirectedTarget = path.join(
    root,
    "redirected",
    "WithMate-visual-check",
  );
  const files: Record<string, string> = {
    "package.json": "{}",
    "package-lock.json": JSON.stringify({
      packages: { "node_modules/electron": { version: "1.2.3" } },
    }),
    "node_modules/electron/package.json": JSON.stringify({ version: "1.2.3" }),
    "node_modules/electron/dist/electron.exe": "",
    "dist-electron/src-electron/main.js": "",
  };
  for (const binary of ["tsc", "tsx", "vite", "install-electron"]) {
    files[`node_modules/.bin/${binary}.cmd`] = "";
  }
  await mkdir(dataRoot, { recursive: true });
  await mkdir(redirectedTarget, { recursive: true });
  await writeFile(path.join(redirectedTarget, "keep.txt"), "keep");
  for (const [relativePath, contents] of Object.entries(files)) {
    const filePath = path.join(repository, relativePath);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, contents);
  }
  return {
    root,
    repository,
    dataRoot,
    target,
    source,
    redirectedTarget,
    /** モードとオプションを非対話の PowerShell に渡し、ハーネスが出力した結果行を読む。 */
    async run(mode?: string, ...flags: string[]): Promise<LaunchReport> {
      const { stdout } = await execute(
        "pwsh.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-File",
          harnessPath,
          "-LauncherPath",
          launcherPath,
          "-RepositoryPath",
          repository,
          "-DataRoot",
          dataRoot,
          ...(mode ? ["-Mode", mode] : []),
          ...flags,
        ],
        { timeout: 30_000, windowsHide: true },
      );
      const line = stdout
        .split(/\r?\n/)
        .find((value) => value.startsWith("RESULT_JSON:"));
      assert.ok(line, stdout);
      return JSON.parse(line.slice("RESULT_JSON:".length)) as LaunchReport;
    },
    /** ケース専用の一時ルートを削除する。 */
    async dispose() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

// @test-value v2
// kind = "contract"
// claim = "既定Reuseはコピー元なしでも指定先を保持し、通常起動へ同じuserDataを渡す"
// oracle = { type = "contract", ref = "README.md#分離したvisual-check" }
// fault = "無指定でコピーを要求する、再利用データを置換する、または別userDataで起動する"
// observable = "既存ファイルの内容とlaunch引数・userData・結果mode"
// observation_boundary = "public-boundary"
// scope = "visual-check launcher Reuse"
// lifecycle = "permanent"
// impact = "再利用する検証データの消失と意図しない本体データ使用を防ぐ"
// distinction = "型検査やDB単体testでは検証scriptの既定modeと起動先を確認できない。Windows上で一時directoryだけを使用する"
// @end-test-value
/** モード省略時はコピー元がなくても再利用し、既存データの内容と起動先を保つ。 */
test(
  "visual-check defaults to Reuse and preserves data without a copy source",
  windowsOnly,
  async () => {
    const fixture = await createFixture();
    try {
      await mkdir(fixture.target);
      await writeFile(path.join(fixture.target, "retained.txt"), "retained");
      const report = await fixture.run();
      assert.equal(report.error, null);
      assert.equal(report.result?.DataMode, "Reuse");
      assert.equal(
        await readFile(path.join(fixture.target, "retained.txt"), "utf8"),
        "retained",
      );
      assert.equal(existsSync(fixture.source), false);
      assert.equal(report.launch?.userDataPath, fixture.target);
      assert.deepEqual(report.launch?.arguments, [
        path.join(
          fixture.repository,
          "dist-electron",
          "src-electron",
          "main.js",
        ),
        "--withmate-visual-check",
      ]);
      assert.deepEqual(report.events, [
        "npm run build",
        "process-scan",
        "launch",
      ]);
    } finally {
      await fixture.dispose();
    }
  },
);

// @test-value v2
// kind = "contract"
// claim = "Freshは環境変数とコピー元に依存せず、固定の検証先だけを空にして起動する"
// oracle = { type = "contract", ref = "docs/runbooks/development-workflow.md#分離したvisual-check" }
// fault = "Freshが固定の検証先を初期化しない、環境変数を保存先に使う、または起動先を誤る"
// observable = "固定先と環境変数の指す先の内容、launch userData・結果mode"
// observation_boundary = "public-boundary"
// scope = "visual-check launcher Fresh"
// lifecycle = "permanent"
// @end-test-value
/** 環境変数のパスには触れず、固定の検証先だけを初期化して起動する。 */
test(
  "Fresh clears only the fixed target even when environment paths differ",
  windowsOnly,
  async () => {
    for (const existing of [false, true]) {
      const fixture = await createFixture();
      try {
        if (existing) {
          await mkdir(fixture.target);
          await writeFile(path.join(fixture.target, "obsolete.txt"), "old");
        }
        const report = await fixture.run("Fresh");
        assert.equal(report.error, null);
        assert.equal(report.result?.DataMode, "Fresh");
        assert.equal(report.result?.UserDataPath, fixture.target);
        assert.equal(report.launch?.userDataPath, fixture.target);
        assert.equal(report.callerUserDataPath, fixture.redirectedTarget);
        assert.equal(
          await readFile(
            path.join(fixture.redirectedTarget, "keep.txt"),
            "utf8",
          ),
          "keep",
        );
        assert.deepEqual(await readdir(fixture.target), [
          "visual-check-process.json",
        ]);
        assert.equal(existsSync(fixture.source), false);
      } finally {
        await fixture.dispose();
      }
    }
  },
);

// @test-value v2
// kind = "invariant"
// claim = "WindowsのRoaming AppDataを取得できなければ、環境変数の保存先に退避せず起動を中止する"
// oracle = { type = "contract", ref = "docs/runbooks/development-workflow.md#分離したvisual-check" }
// fault = "OSのパスが空の場合にAPPDATAなどを利用する"
// observable = "解決エラー、外部操作eventなし、代替パスの既存ファイルとロックなし"
// observation_boundary = "public-boundary"
// scope = "visual-check launcher path resolution failure"
// lifecycle = "permanent"
// @end-test-value
/** OS の保存先が不明なら、代替パスに触れずビルドと起動を見送る。 */
test(
  "missing Roaming AppData stops before using any fallback",
  windowsOnly,
  async () => {
    const fixture = await createFixture();
    try {
      const report = await fixture.run("Fresh", "-UnavailableAppData");
      assert.match(report.error ?? "", /Unable to resolve.*Roaming AppData/);
      assert.deepEqual(report.events, []);
      assert.equal(report.launch, null);
      assert.equal(
        existsSync(`${fixture.redirectedTarget}.lifecycle.lock`),
        false,
      );
      assert.equal(
        await readFile(path.join(fixture.redirectedTarget, "keep.txt"), "utf8"),
        "keep",
      );
    } finally {
      await fixture.dispose();
    }
  },
);

// @test-value v2
// kind = "invariant"
// claim = "不正mode・不存在Reuse・コピー元なしCopy・非directory対象はbuildやprocess操作前に拒否する"
// oracle = { type = "contract", ref = "README.md#分離したvisual-check" }
// fault = "危険なデータ状態を受理するか、拒否より先にbuild・process操作・データ破棄する"
// observable = "エラー、外部操作eventが空、拒否後の既存file内容"
// observation_boundary = "public-boundary"
// scope = "visual-check launcher preflight"
// lifecycle = "permanent"
// impact = "操作誤りによる既存データの消失や稼働中の検証processの不要な停止を防ぐ"
// distinction = "PowerShellのmode別制御は型検査・DB testでは担保できない。小規模fixtureで各拒否境界を実行する"
// @end-test-value
/** 不正なモードや、指定モードで使えない保存先を事前に拒む。 */
test(
  "invalid mode and unsafe data states fail before build or process control",
  windowsOnly,
  async () => {
    const cases = [
      {
        mode: "Unknown",
        state: "missing",
        error: /ValidateSet|validation|argument/i,
      },
      { mode: "Reuse", state: "missing", error: /Fresh.*Copy/ },
      {
        mode: "Copy",
        state: "missing",
        error: /Source userData was not found/,
      },
      { mode: "Fresh", state: "file", error: /must be a directory/ },
      { mode: "Reuse", state: "file", error: /must be a directory/ },
      { mode: "Copy", state: "file", error: /must be a directory/ },
    ];
    for (const entry of cases) {
      const fixture = await createFixture();
      try {
        if (entry.state === "file") {
          await writeFile(fixture.target, "keep");
        }
        const report = await fixture.run(entry.mode);
        assert.match(report.error ?? "", entry.error);
        assert.deepEqual(report.events, []);
        if (entry.state === "file") {
          assert.equal(await readFile(fixture.target, "utf8"), "keep");
        }
      } finally {
        await fixture.dispose();
      }
    }
  },
);

// @test-value v2
// kind = "contract"
// claim = "明示Copyは通常fileとSQLite snapshotで検証先を置換しコピー元を保持する"
// oracle = { type = "contract", ref = "README.md#分離したvisual-check" }
// fault = "Copyを省略する、古い検証データを混入させる、SQLite内容を失う、またはコピー元を変更する"
// observable = "コピー先のfile・SQL行・旧file不在とコピー元のfile・DB bytes"
// observation_boundary = "public-boundary"
// scope = "visual-check launcher Copy"
// lifecycle = "permanent"
// impact = "コピー元の保護と再現用snapshotの一貫性を維持する"
// distinction = "実robocopyとSQLite backupを一時fixtureへ実行する。mockしたコピー結果やbuildだけではデータ境界を確認できない"
// @end-test-value
/** コピー先の古いデータを除き、元の通常ファイルと SQLite の実体を変更せず複製する。 */
test(
  "Copy replaces target files and snapshots SQLite without changing the source",
  windowsOnly,
  async () => {
    const fixture = await createFixture();
    try {
      await mkdir(fixture.source);
      await mkdir(fixture.target);
      await writeFile(
        path.join(fixture.source, "settings.json"),
        '{"value":"source"}',
      );
      await writeFile(path.join(fixture.target, "obsolete.txt"), "old");
      const sourceDatabases = new Map<string, Buffer>();
      for (const name of ["withmate.sqlite", "withmate-v6.db"]) {
        const sourceDb = path.join(fixture.source, name);
        const database = new DatabaseSync(sourceDb);
        database.exec("CREATE TABLE retained(value TEXT)");
        database.prepare("INSERT INTO retained VALUES (?)").run(name);
        database.close();
        sourceDatabases.set(name, await readFile(sourceDb));
      }
      const report = await fixture.run("Copy");
      assert.equal(report.error, null);
      assert.equal(report.result?.DataMode, "Copy");
      assert.equal(
        await readFile(path.join(fixture.target, "settings.json"), "utf8"),
        '{"value":"source"}',
      );
      assert.equal(
        existsSync(path.join(fixture.target, "obsolete.txt")),
        false,
      );
      for (const [name, bytes] of sourceDatabases) {
        const copiedDb = new DatabaseSync(path.join(fixture.target, name), {
          readOnly: true,
        });
        try {
          assert.equal(
            copiedDb.prepare("SELECT value FROM retained").get()?.value,
            name,
          );
        } finally {
          copiedDb.close();
        }
        assert.deepEqual(
          await readFile(path.join(fixture.source, name)),
          bytes,
        );
      }
      assert.equal(
        await readFile(path.join(fixture.source, "settings.json"), "utf8"),
        '{"value":"source"}',
      );
      assert.equal(report.launch?.userDataPath, fixture.target);
    } finally {
      await fixture.dispose();
    }
  },
);

// @test-value v2
// kind = "invariant"
// claim = "ValidateOnlyは全modeでbuildまで行うが検証データを準備せずprocess操作を行わない"
// oracle = { type = "contract", ref = "README.md#分離したvisual-check" }
// fault = "ValidateOnlyでデータを作成・置換したりprocess停止・起動へ進む"
// observable = "Readyとmode、buildだけのevent、target不存在または既存file保持"
// observation_boundary = "public-boundary"
// scope = "visual-check ValidateOnly"
// lifecycle = "permanent"
// @end-test-value
/** 全データモードで検証だけならビルドで止まり、保存先の作成や置換は行わない。 */
test(
  "ValidateOnly builds without preparing data or controlling processes in all modes",
  windowsOnly,
  async () => {
    for (const [mode, existing] of [
      ["Fresh", false],
      ["Fresh", true],
      ["Reuse", true],
      ["Copy", true],
    ] as const) {
      const fixture = await createFixture();
      try {
        if (existing) {
          await mkdir(fixture.target);
          await writeFile(path.join(fixture.target, "keep.txt"), "keep");
        }
        if (mode === "Copy") await mkdir(fixture.source);
        const report = await fixture.run(mode, "-ValidateOnly");
        assert.equal(report.error, null);
        assert.equal(report.result?.Ready, true);
        assert.equal(report.result?.DataMode, mode);
        assert.deepEqual(report.events, ["npm run build"]);
        assert.equal(report.launch, null);
        if (existing) {
          assert.deepEqual(await readdir(fixture.target), ["keep.txt"]);
          assert.equal(
            await readFile(path.join(fixture.target, "keep.txt"), "utf8"),
            "keep",
          );
        } else {
          assert.equal(existsSync(fixture.target), false);
        }
      } finally {
        await fixture.dispose();
      }
    }
  },
);

// @test-value v2
// kind = "invariant"
// claim = "全modeはjunctionの検証先を拒否し、そのリンク先を変更しない"
// oracle = { type = "contract", ref = "Issue #855: コピー元と再利用データの意図しない破棄を防ぐ" }
// fault = "データmode分岐がreparse pointの拒否を迂回する"
// observable = "junction拒否エラー、外部操作eventが空、リンク先file保持"
// observation_boundary = "public-boundary"
// scope = "visual-check target path protection"
// lifecycle = "permanent"
// @end-test-value
/** モードを問わずジャンクションを保存先として拒み、リンク先のファイルを変更しない。 */
test(
  "all modes reject a junction target without touching its contents",
  windowsOnly,
  async () => {
    for (const mode of ["Fresh", "Reuse", "Copy"]) {
      const fixture = await createFixture();
      try {
        await mkdir(fixture.source);
        await writeFile(path.join(fixture.source, "keep.txt"), "keep");
        await symlink(fixture.source, fixture.target, "junction");
        const report = await fixture.run(mode);
        assert.match(report.error ?? "", /junction or symbolic link/);
        assert.deepEqual(report.events, []);
        assert.equal(
          await readFile(path.join(fixture.source, "keep.txt"), "utf8"),
          "keep",
        );
      } finally {
        await fixture.dispose();
      }
    }
  },
);

// @test-value v2
// kind = "invariant"
// claim = "FreshとReuseは安全に停止できるprocessがなくlockfileが残る場合、既存データを変更せず起動を拒否する"
// oracle = { type = "contract", ref = "docs/runbooks/development-workflow.md#分離したvisual-check" }
// fault = "lock確認を省略するか、Freshの初期化をlock確認より先に行う"
// observable = "lockエラー、launchなし、lockfileと保存fileの内容"
// observation_boundary = "public-boundary"
// scope = "visual-check Fresh and Reuse lock protection"
// lifecycle = "permanent"
// impact = "使用中の検証データへの多重起動と破損を防ぐ"
// distinction = "reparse拒否やDB単体testとは別に、実際のlauncherでlockfileが残る場合の停止を確かめる"
// @end-test-value
/** 所有プロセスを特定できないロックは残し、同じ保存先への起動を見送る。 */
test(
  "Fresh and Reuse refuse an unidentified userData lock without deleting data",
  windowsOnly,
  async () => {
    for (const mode of ["Fresh", "Reuse"]) {
      const fixture = await createFixture();
      try {
        await mkdir(fixture.target);
        await writeFile(path.join(fixture.target, "lockfile"), "in use");
        await writeFile(path.join(fixture.target, "keep.txt"), "keep");
        const report = await fixture.run(mode);
        assert.match(report.error ?? "", /remains locked/);
        assert.deepEqual(report.events, ["npm run build", "process-scan"]);
        assert.equal(report.launch, null);
        assert.equal(
          await readFile(path.join(fixture.target, "lockfile"), "utf8"),
          "in use",
        );
        assert.equal(
          await readFile(path.join(fixture.target, "keep.txt"), "utf8"),
          "keep",
        );
      } finally {
        await fixture.dispose();
      }
    }
  },
);
