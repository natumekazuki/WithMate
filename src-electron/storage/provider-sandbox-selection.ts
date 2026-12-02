import {
  DEFAULT_CODEX_SANDBOX_MODE,
  normalizeCodexSandboxMode,
  type CodexSandboxMode,
} from "../../src-shared/settings/codex-sandbox-mode.js";

/** 既存列に保存する、従来値と Provider の明示選択。 */
type SandboxSelection = {
  codexSandboxMode: CodexSandboxMode;
  providerSandboxMode?: CodexSandboxMode;
};

// 裸の ID は従来の Codex 設定。ほかの Provider の明示選択だけを区別して保存する。
const explicitPrefix = "provider:";

/** 未指定の旧行と、ほかの Provider の明示選択を区別する。 */
export function writeSandboxSelection(
  selection: Partial<SandboxSelection>,
): string {
  return selection.providerSandboxMode
    ? explicitPrefix + selection.providerSandboxMode
    : (selection.codexSandboxMode ?? "");
}

/** 旧行を明示選択に変換せずに読み出す。 */
export function readSandboxSelection(value: string): SandboxSelection {
  if (!value.startsWith(explicitPrefix)) {
    return { codexSandboxMode: normalizeCodexSandboxMode(value) };
  }
  return {
    codexSandboxMode: DEFAULT_CODEX_SANDBOX_MODE,
    providerSandboxMode: value.slice(explicitPrefix.length) as CodexSandboxMode,
  };
}
