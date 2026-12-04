import { createRequire } from "node:module";

const moduleName = process.versions.electron ? "original-fs" : "node:fs";

/** ディレクトリ一覧の子プロセスで使う実ファイルシステムの Promise API のモジュール名。 */
export const physicalFsModule = `${moduleName}/promises`;

/** ユーザーのパスを仮想 ASAR ディレクトリとして解釈しない同期ファイル API。 */
export const physicalFsSync: typeof import("node:fs") = createRequire(
  import.meta.url,
)(moduleName);

/** 同じ実ファイルシステムを使う非同期ファイル API。 */
export const physicalFs = physicalFsSync.promises;
