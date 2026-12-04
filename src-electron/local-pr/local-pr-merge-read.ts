import { createHash } from "node:crypto";
import path from "node:path";
import { physicalFs } from "../files/physical-fs.js";
import { gitUtf8, localPrGit, runLocalPrGit } from "./local-pr-git.js";

const { lstat, readFile, readlink, realpath } = physicalFs;

const indexEntry =
  /(?<mode>\d{6}) (?<oid>[a-f0-9]+) 0\t(?<name>[^\0]+)\0  ctime: (?<ctime>\d+:\d+)\n  mtime: (?<mtime>\d+:\d+)\n  dev: \d+\tino: \d+\n  uid: \d+\tgid: \d+\n  size: (?<size>\d+)\tflags: [a-f0-9]+\n/guy;

/** Git が表示する秒とナノ秒を、ファイル情報と比較できる時刻にする。 */
function indexTime(value: string): bigint {
  const [seconds, nanos] = value.split(":");
  return BigInt(seconds) * 1_000_000_000n + BigInt(nanos);
}

/** Git の追跡済みファイルだけを、フィルターや外部 diff を起動しない方法で確認する。 */
export async function observeCheckoutChanges(
  root: string,
  gitDir: string,
  old: string,
): Promise<"clean" | "dirty" | "unavailable"> {
  const indexPath = path.join(gitDir, "index");
  const index = await lstat(indexPath, { bigint: true });
  const staged = await localPrGit(root, [
    "diff-index",
    "--cached",
    "--name-only",
    "-z",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=dirty",
    old,
    "--",
  ]);
  if (staged.length) return "dirty";
  const entries = gitUtf8(
    await localPrGit(root, ["ls-files", "--stage", "--debug", "-z"]),
  );
  const filemode = await runLocalPrGit(root, [
    "config",
    "--type=bool",
    "--get",
    "core.filemode",
  ]);
  if (filemode.code > 1) return "unavailable";
  const checkMode = filemode.stdout.toString().trim() !== "false";
  const inspect: Array<{ name: string; oid: string; symlink: boolean }> = [];
  const matches = Array.from(entries.matchAll(indexEntry));
  if (
    matches.reduce((size, entry) => size + entry[0].length, 0) !==
    entries.length
  )
    return "unavailable";
  for (let start = 0; start < matches.length; start += 128) {
    const results = await Promise.all(
      matches.slice(start, start + 128).map(async ({ groups }) => {
        const { mode, oid, name, ctime, mtime, size } = groups!;
        const file = path.join(root, name);
        const stat = await lstat(file, { bigint: true }).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT" || error.code === "ENOTDIR")
              return null;
            throw error;
          },
        );
        if (!stat) return "dirty";
        if (mode === "160000") {
          // サブモジュール内の編集は既存の status と同じく無視し、先端コミットだけを見る。
          if (!stat.isDirectory()) return "dirty";
          const metadata = await lstat(path.join(file, ".git")).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return null;
              throw error;
            },
          );
          if (!metadata) return null;
          const head = await localPrGit(file, [
            "rev-parse",
            "--verify",
            "HEAD",
          ]);
          return head.toString().trim() === oid ? null : "dirty";
        }
        if (
          mode !== "120000" &&
          (!stat.isFile() ||
            (checkMode &&
              ((stat.mode & 0o100n) !== 0n) !== (mode === "100755")))
        )
          return "dirty";
        if (mode === "120000" && !stat.isSymbolicLink() && !stat.isFile())
          return "dirty";
        // Git for Windows は index の ctime にファイルの作成時刻を記録する。
        const statusChangeTime =
          process.platform === "win32" ? stat.birthtimeNs : stat.ctimeNs;
        if (
          stat.mtimeNs === indexTime(mtime) &&
          statusChangeTime === indexTime(ctime) &&
          stat.size === BigInt(size) &&
          stat.mtimeNs < index.mtimeNs
        )
          return null;
        return { name, oid, symlink: mode === "120000" };
      }),
    );
    for (const result of results) {
      if (result === "dirty") return "dirty";
      if (result) inspect.push(result);
    }
  }
  const currentIndex = await lstat(indexPath, { bigint: true });
  if (index.mtimeNs !== currentIndex.mtimeNs || index.ino !== currentIndex.ino)
    return "unavailable";
  if (!inspect.length) return "clean";

  const attrs = gitUtf8(
    await localPrGit(
      root,
      [
        "check-attr",
        "-z",
        "--stdin",
        "filter",
        "ident",
        "working-tree-encoding",
      ],
      inspect.map(({ name }) => `${name}\0`).join(""),
    ),
  ).split("\0");
  if (attrs.length !== inspect.length * 9 + 1) return "unavailable";
  const filters = await runLocalPrGit(root, [
    "config",
    "--null",
    "--name-only",
    "--get-regexp",
    "^filter\\..*\\.(clean|process|required)$",
  ]);
  if (filters.code > 1) return "unavailable";
  const filterNames = new Set(
    gitUtf8(filters.stdout).split("\0").filter(Boolean),
  );
  let uncertain = false;
  for (const [i, { name, oid, symlink }] of inspect.entries()) {
    const file = path.join(root, name);
    // 末尾以外のリンクの先にあるファイルは読まず、追跡ファイルの置き換えとして扱う。
    if ((await realpath(path.dirname(file))) !== path.dirname(file))
      return "dirty";
    const [filter, ident, encoding] = [2, 5, 8].map(
      (offset) => attrs[i * 9 + offset],
    );
    if (
      !symlink &&
      (["clean", "process", "required"].some((key) =>
        filterNames.has(`filter.${filter}.${key}`),
      ) ||
        ident === "set" ||
        !["unspecified", "unset"].includes(encoding))
    ) {
      uncertain = true;
      continue;
    }
    const stat = await lstat(file);
    if (!stat.isFile() && !(symlink && stat.isSymbolicLink()))
      return "unavailable";
    const content =
      symlink && stat.isSymbolicLink()
        ? await readlink(file, { encoding: "buffer" })
        : await readFile(file);
    /** Git の正規化や外部プログラムに渡さず、読み取ったバイト列の blob ID を求める。 */
    const blob = (bytes: Buffer) =>
      createHash(oid.length === 40 ? "sha1" : "sha256")
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest("hex");
    if (blob(content) === oid) continue;
    if (
      !symlink &&
      blob(
        Buffer.from(
          content.toString("latin1").replace(/\r\n/gu, "\n"),
          "latin1",
        ),
      ) === oid
    ) {
      // 改行だけの差は、適用される Git の属性次第で未変更になる。
      uncertain = true;
    } else return "dirty";
  }
  return uncertain ? "unavailable" : "clean";
}
