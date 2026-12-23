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
      const name = "withmate.sqlite";
      const sourceDb = path.join(fixture.source, name);
      const database = new DatabaseSync(sourceDb);
      database.exec("CREATE TABLE retained(value TEXT)");
      database.prepare("INSERT INTO retained VALUES (?)").run(name);
      database.close();
      const bytes = await readFile(sourceDb);
      const retired = "withmate-v6.db";
      await writeFile(path.join(fixture.source, retired), "not sqlite");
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
      assert.deepEqual(await readFile(path.join(fixture.source, name)), bytes);
      assert.equal(existsSync(path.join(fixture.target, retired)), false);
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
