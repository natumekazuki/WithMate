/** 診断対象のDB。稼働用と未対応のスキーマを区別する。 */
export type AppDatabaseCompatibilityMode = "current" | "unsupported";

/** DBファイルが未作成、作成予定、利用可能、不正、未対応のどれかを示す。 */
export type AppDatabaseFileStatus =
  "missing" | "pending-create" | "ready" | "invalid" | "unsupported";

/** 診断するファイルの役割。 */
export type AppDatabaseFileRole = "runtime";

/** ファイル単位の存在・スキーマ検証結果と、実行DBとして選択できるかどうか。 */
export type AppDatabaseFileDiagnostics = {
  fileName: string;
  path: string;
  exists: boolean;
  role: AppDatabaseFileRole;
  expectedSchemaVersion: number | null;
  userVersion: number | null;
  schemaValid: boolean;
  runtimeEligible: boolean;
  valid: boolean;
  status: AppDatabaseFileStatus;
};

/** 実際のユーザーデータ先で選ばれたDBと、調べた候補ファイルおよび警告。 */
export type AppDatabaseDiagnostics = {
  userDataPath: string;
  userDataPathOverrideApplied: boolean;
  activeDatabasePath: string;
  activeFileName: string;
  compatibilityMode: AppDatabaseCompatibilityMode;
  schemaVersion: number | null;
  userVersion: number | null;
  schemaValid: boolean;
  runtimeCompatible: boolean;
  exists: boolean;
  valid: boolean;
  files: AppDatabaseFileDiagnostics[];
  warnings: string[];
};
