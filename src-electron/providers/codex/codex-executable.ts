import { constants } from "node:fs";
import { access, open, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { ProviderModelSetupError } from "../provider-runtime.js";

const npmPackage = "@openai/codex";
const npmEntry = "bin/codex.js";
const windows = process.platform === "win32";
const executableName = windows ? "codex.exe" : "codex";

/** 端末の PATH から、シェルやプロジェクトの npm 依存を介さず起動する CLI を選ぶ。 */
export async function resolveCodexExecutable(
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const searchPath = Object.entries(env).find(
    ([key]) => key.toLowerCase() === "path",
  )?.[1];
  for (const entry of (searchPath ?? "").split(path.delimiter)) {
    const directory = windows ? entry.replace(/^"(.*)"$/u, "$1") : entry;
    if (
      !path.isAbsolute(directory) ||
      (windows && path.parse(directory).root.length === 1) ||
      // npm run は端末で設定した PATH の前に project-local の .bin を加える。
      (path.basename(path.dirname(directory)) === "node_modules" &&
        path.basename(directory) === ".bin")
    )
      continue;

    const candidate = await realpath(
      path.join(directory, executableName),
    ).catch(() => null);
    if (candidate && (await isNativeExecutable(candidate))) return candidate;

    const root = windows
      ? await windowsNpmPackage(directory)
      : candidate &&
          path.basename(candidate) === "codex.js" &&
          path.basename(path.dirname(candidate)) === "bin"
        ? path.dirname(path.dirname(candidate))
        : null;
    const native = root && (await npmNativeExecutable(root));
    if (native) return native;
  }
  throw new ProviderModelSetupError(
    "Codex CLI not found. Install the official Codex CLI and add it to PATH, then restart WithMate.",
  );
}

/** npm の既知の起動先だけを読み取り、cmd や PowerShell は起動しない。 */
async function windowsNpmPackage(directory: string): Promise<string | null> {
  for (const [shim, entry] of [
    ["codex.cmd", '"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js"'],
    ["codex.ps1", '"$basedir/node_modules/@openai/codex/bin/codex.js"'],
  ]) {
    const script = await readFile(path.join(directory, shim), "utf8").catch(
      () => "",
    );
    if (script.toLowerCase().includes(entry.toLowerCase()))
      return path.join(directory, "node_modules", npmPackage);
  }
  return null;
}

/** 公式 npm ランチャーと同じネイティブ配置を、インストール先の中だけで探す。 */
async function npmNativeExecutable(root: string): Promise<string | null> {
  const targets = {
    win32: "pc-windows-msvc",
    darwin: "apple-darwin",
    linux: "unknown-linux-musl",
  };
  const target = targets[process.platform as keyof typeof targets];
  const cpu =
    process.arch === "x64"
      ? "x86_64"
      : process.arch === "arm64"
        ? "aarch64"
        : null;
  if (!target || !cpu) return null;
  try {
    root = await realpath(root);
    const { name, bin } = JSON.parse(
      await readFile(path.join(root, "package.json"), "utf8"),
    );
    if (name !== npmPackage || bin?.codex !== npmEntry) return null;
  } catch {
    return null;
  }

  const platformPackage =
    "@openai/codex-" + process.platform + "-" + process.arch;
  for (const packageRoot of [
    path.join(root, "node_modules", platformPackage),
    path.join(root, "..", "..", platformPackage),
    root,
  ]) {
    const candidate = await realpath(
      path.join(
        packageRoot,
        "vendor",
        cpu + "-" + target,
        "bin",
        executableName,
      ),
    ).catch(() => null);
    if (candidate && (await isNativeExecutable(candidate))) return candidate;
  }
  return null;
}

/** 同名のスクリプトを POSIX の shebang やシェルへの暗黙の委譲で実行させない。 */
async function isNativeExecutable(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.X_OK);
    const handle = await open(file, "r");
    try {
      const header = Buffer.alloc(4);
      if ((await handle.read(header)).bytesRead !== header.length) return false;
      if (windows) return header.subarray(0, 2).toString("ascii") === "MZ";
      const magic = header.readUInt32BE();
      return process.platform === "darwin"
        ? [0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(magic)
        : magic === 0x7f454c46;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}
