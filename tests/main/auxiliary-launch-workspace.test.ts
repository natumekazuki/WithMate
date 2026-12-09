import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AuxiliarySessionService } from "../../src-electron/auxiliary/auxiliary-session-service.js";
import { AuxiliarySessionStorage } from "../../src-electron/auxiliary/auxiliary-session-storage.js";
import { ProviderRuntimeOperationCoordinator } from "../../src-electron/providers/provider-runtime-operation-coordinator.js";
import { SessionLaunchSelectionService } from "../../src-electron/session/session-launch-selection-service.js";
import { SessionStorageV6 } from "../../src-electron/session/session-storage-v6.js";
import type {
  CharacterCatalogEntry,
  CharacterRuntimeSnapshot,
} from "../../src-shared/character/character-catalog.js";
import { buildNewSession } from "../../src-shared/session/session-state.js";
import { DEFAULT_APPROVAL_MODE } from "../../src-shared/settings/approval-mode.js";
import { normalizeAppSettings } from "../../src-shared/settings/provider-settings-state.js";

// @test-value v2
// kind = "contract"
// claim = "latest-sessionのAuxiliary作成では、指定Providerと親Workspaceに合うモデルが選ばれる"
// oracle = { type = "contract", ref = "src-electron/settings/provider-model-discovery-service.ts; src-electron/auxiliary/auxiliary-session-runtime-assembly.ts" }
// fault = "親Workspaceまたは指定Providerを落とし、別のモデルでAuxiliaryを作成する"
// observable = "公開の作成操作が返すAuxiliaryのProviderとモデル"
// observation_boundary = "public-boundary"
// scope = "auxiliary-launch-selection"
// lifecycle = "permanent"
// @end-test-value
/** 親と異なる Provider で Auxiliary を作り、親の Workspace 向けのモデルが選ばれることを確認する。 */
test("latest-session の Auxiliary 作成は親の Workspace 向けモデルを選ぶ", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-launch-workspace-"),
  );
  const sessionStorage = new SessionStorageV6(path.join(directory, "app.db"));
  const auxiliaryStorage = new AuxiliarySessionStorage(
    path.join(directory, "app.db"),
  );
  try {
    const workspacePath = "C:/parent-workspace";
    const parent = buildNewSession({
      id: "parent-workspace",
      taskTitle: "parent",
      workspaceLabel: "parent-workspace",
      workspacePath,
      branch: "main",
      characterId: "main-character",
      character: "Main",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: DEFAULT_APPROVAL_MODE,
      provider: "codex",
    });
    sessionStorage.upsertSession(parent);

    const character: CharacterCatalogEntry = {
      id: "aux-character",
      name: "Auxiliary",
      description: "",
      iconFilePath: "",
      theme: { main: "#6f8cff", sub: "#6fb8c7" },
      state: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    const characterSnapshot: CharacterRuntimeSnapshot = {
      characterId: character.id,
      name: character.name,
      description: "",
      iconFilePath: "",
      theme: character.theme,
      definitionMarkdown: "# Auxiliary",
      definitionSha256: "test",
      definitionByteSize: 11,
      snapshotAt: "2026-01-01T00:00:00.000Z",
    };
    const resolver = new SessionLaunchSelectionService({
      /** 作成時に明示したCopilotを使える設定を返す。 */
      getAppSettings: () =>
        normalizeAppSettings({
          codingProviderSettings: { copilot: { enabled: true } },
        }),
      /** 保存済み候補による上書きを避け、カタログからの既定値解決へ進む。 */
      getLatestSessionSummaryForProvider: () => null,
      /** 照会引数を記録し、作業領域を取り違えると選ばれるモデルを変える。 */
      getModelCatalogSnapshot: (workspace, providerId) => {
        const model =
          workspace === workspacePath && providerId === "copilot"
            ? "parent-workspace-model"
            : "other-workspace-model";
        return {
          providers: [
            {
              id: "copilot",
              label: "Copilot",
              defaultModelId: providerId ? model : "",
              defaultReasoningEffort: providerId ? "high" : "",
              models: providerId
                ? [{ id: model, label: model, reasoningEfforts: ["high"] }]
                : [],
            },
          ],
        };
      },
    });
    const coordinator = new ProviderRuntimeOperationCoordinator();
    const service = new AuxiliarySessionService({
      /** 親の設定はテスト用 DB から読み込む。 */
      getParentSession: (id) => sessionStorage.getSession(id),
      /** 作成された Auxiliary の保存先を返す。 */
      getStorage: () => auxiliaryStorage,
      /** 起動時のモデルを Provider と Workspace に応じて解決する。 */
      resolveSessionLaunchSelection: (providerId, workspace) =>
        resolver.resolve(providerId, workspace),
      /** Auxiliary 作成の確定を Provider の設定変更と直列化する。 */
      runProviderRuntimeOperationExclusive: (operation) =>
        coordinator.runExclusive(operation),
      /** Auxiliary 用の Character 候補を返す。 */
      listActiveCharacters: () => [character],
      /** 選択した Character の保存用スナップショットを返す。 */
      createCharacterRuntimeSnapshot: () => characterSnapshot,
    });

    const created = await service.createAuxiliarySession({
      parentSessionId: parent.id,
      provider: "copilot",
      runtimeSelection: "latest-session",
    });

    assert.equal(created.provider, "copilot");
    assert.equal(created.model, "parent-workspace-model");
  } finally {
    auxiliaryStorage.close();
    sessionStorage.close();
    await rm(directory, { recursive: true, force: true });
  }
});
