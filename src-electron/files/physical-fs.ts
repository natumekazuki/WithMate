import { createRequire } from "node:module";

/** Main とディレクトリ一覧の子プロセスで使う実ファイルシステムのモジュール名。 */
export const physicalFsModule = process.versions.electron
  ? "original-fs/promises"
  : "node:fs/promises";

/** ユーザーのファイルを Electron の仮想 ASAR ディレクトリとして解釈しない。 */
export const physicalFs: typeof import("node:fs/promises") = createRequire(
  import.meta.url,
)(physicalFsModule);
