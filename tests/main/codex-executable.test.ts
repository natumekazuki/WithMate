import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { resolveCodexExecutable } from "../../src-electron/providers/codex/codex-executable.js";
import { ProviderModelSetupError } from "../../src-electron/providers/provider-runtime.js";

const windows = process.platform === "win32";
const filename = windows ? "codex.exe" : "codex";
const header = windows
  ? "4d5a9000"
  : process.platform === "darwin"
    ? "cffaedfe"
    : "7f454c46";

/** 実 CLI を必要としない一時インストール先を用意する。 */
async function fixture(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "withmate codex "));
  /** テストが所有する一時配置だけを片付ける。 */
  t.after(() => rm(root, { recursive: true, force: true }));
  return realpath(root);
}

/** PATH で見つかる同名スクリプトや npm run が加えた .bin を起動候補にしない。 */
test("Codex uses native executables from the terminal PATH only", async (t) => {
  const root = await fixture(t);
  const local = path.join(root, "node_modules", ".bin");
  const scripts = path.join(root, "scripts");
  const global = path.join(root, "global");
  await Promise.all(
    [local, scripts, global].map((dir) => mkdir(dir, { recursive: true })),
  );
  await writeFile(path.join(local, filename), Buffer.from(header, "hex"), {
    mode: 0o755,
  });
  await writeFile(
    path.join(scripts, windows ? "codex.cmd" : "codex"),
    "#!/bin/sh\nexit 1\n",
    { mode: 0o755 },
  );
  const excluded = [".", local].join(path.delimiter);
  if (process.platform !== "darwin") {
    await assert.rejects(resolveCodexExecutable({ Path: excluded }), {
      message: /Codex CLI not found/,
    });
  }
  const native = path.join(global, filename);
  await writeFile(native, Buffer.from(header, "hex"), { mode: 0o755 });
  assert.equal(
    await resolveCodexExecutable({ Path: excluded + path.delimiter + global }),
    native,
  );
  await assert.rejects(
    resolveCodexExecutable({
      Path: [excluded, scripts, global].join(path.delimiter),
    }),
    (error) =>
      error instanceof ProviderModelSetupError &&
      error.message.includes("not a runnable native executable"),
  );
});

/** Electron と CPU が異なる公式 npm 導入も、シムを実行せず同じインストールの実行物へ解決する。 */
test(
  "Codex resolves the Windows global npm shim to its native executable",
  { skip: !windows },
  async (t) => {
    const prefix = await fixture(t);
    const npmRoot = path.join(prefix, "node_modules", "@openai", "codex");
    const arch = process.arch === "arm64" ? "x64" : "arm64";
    const cpu = arch === "arm64" ? "aarch64" : "x86_64";
    const platformRoot = path.join(
      npmRoot,
      "node_modules",
      "@openai",
      "codex-win32-" + arch,
    );
    const bin = path.join(
      platformRoot,
      "vendor",
      cpu + "-pc-windows-msvc",
      "bin",
    );
    await mkdir(bin, { recursive: true });
    await writeFile(
      path.join(npmRoot, "package.json"),
      JSON.stringify({
        name: "@openai/codex",
        bin: { codex: "bin/codex.js" },
        optionalDependencies: {
          ["@openai/codex-win32-" + arch]:
            "npm:@openai/codex@1.2.3-win32-" + arch,
          ["@openai/codex-win32-" + process.arch]:
            "npm:@openai/codex@1.2.3-win32-" + process.arch,
        },
      }),
    );
    await writeFile(
      path.join(platformRoot, "package.json"),
      JSON.stringify({
        name: "@openai/codex",
        version: "1.2.3-win32-" + arch,
      }),
    );
    const stale = path.join(
      prefix,
      "node_modules",
      "@openai",
      "codex-win32-" + process.arch,
    );
    const staleCpu = process.arch === "arm64" ? "aarch64" : "x86_64";
    const staleBin = path.join(
      stale,
      "vendor",
      staleCpu + "-pc-windows-msvc",
      "bin",
    );
    await mkdir(staleBin, { recursive: true });
    await writeFile(
      path.join(stale, "package.json"),
      JSON.stringify({
        name: "@openai/codex",
        version: "0.9.8-win32-" + process.arch,
      }),
    );
    await writeFile(path.join(staleBin, filename), Buffer.from(header, "hex"));
    const native = path.join(bin, filename);
    await writeFile(native, Buffer.from(header, "hex"));
    await writeFile(
      path.join(prefix, "codex.cmd"),
      '"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\n',
    );
    const env = { Path: '"' + prefix + '"' };
    assert.equal(await resolveCodexExecutable(env), native);
    await rm(path.join(prefix, "codex.cmd"));
    await writeFile(
      path.join(prefix, "codex.ps1"),
      '& "node.exe" "$basedir/node_modules/@openai/codex/bin/codex.js" $args\n',
    );
    assert.equal(await resolveCodexExecutable(env), native);
  },
);
