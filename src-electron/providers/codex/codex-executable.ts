import { constants } from "node:fs";
import {
  access,
  lstat,
  open,
  readFile,
  realpath,
  stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { ProviderModelSetupError } from "../provider-runtime.js";

const npmPackage = "@openai/codex";
const npmEntry = "bin/codex.js";
const windows = process.platform === "win32";
const executableName = windows ? "codex.exe" : "codex";
const installHint =
  "Install or repair the official Codex CLI and make it available on PATH, then restart WithMate.";
const windowsNpmEntries: Record<string, string> = {
  ".cmd": '"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js"',
  ".ps1": '"$basedir/node_modules/@openai/codex/bin/codex.js"',
};

/** 端末の PATH から、シェルやプロジェクトの npm 依存を介さず起動する CLI を選ぶ。 */
export async function resolveCodexExecutable(
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const searchPath = Object.entries(env).find(
    ([key]) => key.toLowerCase() === "path",
  )?.[1];
  const pathExtensions = Object.entries(env).find(
    ([key]) => key.toLowerCase() === "pathext",
  )?.[1];
  const names = windows
    ? [
        ...new Set([
          ...(pathExtensions || ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";"),
          ".exe",
          ".cmd",
          ".ps1",
        ]),
      ]
        .filter((extension) => /^\.[a-z0-9]+$/u.test(extension))
        .map((extension) => "codex" + extension)
    : ["codex"];
  const directories = (searchPath ?? "").split(path.delimiter);
  if (process.platform === "darwin") {
    // Finder からの起動でも、公式インストーラーと Homebrew の既定先だけは使えるようにする。
    directories.push(
      path.join(homedir(), ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
    );
  }
  for (const entry of directories) {
    const directory = windows ? entry.replace(/^"(.*)"$/u, "$1") : entry;
    if (
      !path.isAbsolute(directory) ||
      (windows && path.parse(directory).root.length === 1) ||
      // npm run は端末で設定した PATH の前に project-local の .bin を加える。
      (path.basename(path.dirname(directory)).toLowerCase() ===
        "node_modules" &&
        path.basename(directory).toLowerCase() === ".bin")
    )
      continue;

    for (const name of names) {
      const candidate = path.join(directory, name);
      try {
        if ((await lstat(candidate)).isDirectory()) continue;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        throw setupError("The Codex CLI candidate could not be inspected.");
      }
      // 最初のコマンドが壊れていても、利用者が選んでいない別の導入には切り替えない。
      return resolveCandidate(candidate);
    }
  }
  throw setupError("Codex CLI not found.");
}

/** 秘密値を含めず、候補の不在と既存の導入を直す必要がある場合を区別する。 */
function setupError(reason: string): ProviderModelSetupError {
  return new ProviderModelSetupError(reason + " " + installHint);
}

/** 最初の候補を直接起動できる実行物か公式 npm エントリとして解決する。 */
async function resolveCandidate(candidate: string): Promise<string> {
  const resolved = await realpath(candidate).catch(() => null);
  if (!resolved)
    throw setupError("The Codex CLI command could not be resolved.");
  const extension = path.extname(candidate).toLowerCase();
  if (
    (!windows || extension === ".exe") &&
    (await isNativeExecutable(resolved))
  )
    return resolved;

  let root: string;
  if (windows) {
    const entry = windowsNpmEntries[extension];
    const script = entry
      ? await readFile(resolved, "utf8").catch(() => "")
      : "";
    if (!entry || !script.toLowerCase().includes(entry.toLowerCase())) {
      throw setupError(
        "The Codex CLI command is not a runnable native executable or an official npm launcher.",
      );
    }
    root = path.join(path.dirname(candidate), "node_modules", npmPackage);
  } else {
    if (
      path.basename(resolved) !== "codex.js" ||
      path.basename(path.dirname(resolved)) !== "bin"
    ) {
      throw setupError(
        "The Codex CLI command is not a runnable native executable or an official npm launcher.",
      );
    }
    root = path.dirname(path.dirname(resolved));
  }
  return npmNativeExecutable(root);
}

/** 公式 npm ランチャーと同じネイティブ配置を、インストール先の中だけで探す。 */
async function npmNativeExecutable(root: string): Promise<string> {
  const targets = {
    win32: "pc-windows-msvc",
    darwin: "apple-darwin",
    linux: "unknown-linux-musl",
  };
  const target = targets[process.platform as keyof typeof targets];
  if (!target)
    throw setupError(
      "This platform is not supported by the Codex npm launcher.",
    );
  const manifest = await readManifest(root);
  if (manifest?.name !== npmPackage || manifest.bin?.codex !== npmEntry) {
    throw setupError(
      "The official Codex npm installation is missing or invalid.",
    );
  }

  // npm が選んだ Node の CPU は Electron と同じとは限らない。
  const arches = process.arch === "arm64" ? ["arm64", "x64"] : ["x64", "arm64"];
  for (const arch of arches) {
    const cpu = arch === "arm64" ? "aarch64" : "x86_64";
    const platformPackage = "@openai/codex-" + process.platform + "-" + arch;
    for (const packageRoot of [
      path.join(root, "node_modules", platformPackage),
      path.join(root, "..", "..", platformPackage),
      root,
    ]) {
      if (packageRoot !== root) {
        // 同じ npm prefix に残る別版の native package を、この launcher の依存と取り違えない。
        const expected = manifest.optionalDependencies?.[platformPackage];
        if (!expected) continue;
        const installed = await readManifest(packageRoot);
        if (
          installed?.name !== npmPackage ||
          expected !== "npm:" + npmPackage + "@" + installed.version
        )
          continue;
      }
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
  }
  throw setupError(
    "The official Codex npm installation has no runnable native CLI.",
  );
}

/** npm が記録したランチャーと native package の対応を読む。 */
async function readManifest(root: string): Promise<{
  name?: string;
  version?: string;
  bin?: { codex?: string };
  optionalDependencies?: Record<string, string>;
} | null> {
  try {
    return JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  } catch {
    return null;
  }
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
