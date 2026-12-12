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
  const excluded = [".", local, scripts].join(path.delimiter);
  await assert.rejects(
    resolveCodexExecutable({ Path: excluded }),
    ProviderModelSetupError,
  );
  const native = path.join(global, filename);
  await writeFile(native, Buffer.from(header, "hex"), { mode: 0o755 });
  assert.equal(
    await resolveCodexExecutable({ Path: excluded + path.delimiter + global }),
    native,
  );
});

/** Windows の npm シムを介さず、同じインストールのプラットフォーム用実行ファイルを起動できるようにする。 */
test(
  "Codex resolves the Windows global npm shim to its native executable",
  { skip: !windows },
  async (t) => {
    const prefix = await fixture(t);
    const npmRoot = path.join(prefix, "node_modules", "@openai", "codex");
    const cpu = process.arch === "arm64" ? "aarch64" : "x86_64";
    const bin = path.join(
      npmRoot,
      "node_modules",
      "@openai",
      "codex-win32-" + process.arch,
      "vendor",
      cpu + "-pc-windows-msvc",
      "bin",
    );
    await mkdir(bin, { recursive: true });
    await writeFile(
      path.join(npmRoot, "package.json"),
      JSON.stringify({ name: "@openai/codex", bin: { codex: "bin/codex.js" } }),
    );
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
