import { AuxiliarySessionService } from "../../../src-electron/auxiliary/auxiliary-session-service.js";
import { AuxiliarySessionStorage } from "../../../src-electron/auxiliary/auxiliary-session-storage.js";
import { SessionStorageV6 } from "../../../src-electron/session/session-storage-v6.js";

/** 親をテスト側で与える作成テストでも、Crew の照会には本番と同じ V6 スキーマを使う。 */
export function openAuxiliaryCreationStorage(
  dbPath: string,
): AuxiliarySessionStorage {
  new SessionStorageV6(dbPath).close();
  return new AuxiliarySessionStorage(dbPath);
}

/** Provider アダプターのテストで、実 Auxiliary 作成に固定の合成 Character を供給する。 */
export function createAuxiliaryRuntimeFixture(
  deps: Pick<
    ConstructorParameters<typeof AuxiliarySessionService>[0],
    "getParentSession" | "getStorage" | "getModelCatalogSnapshot"
  >,
): AuxiliarySessionService {
  const character = {
    id: "aux-fixture",
    name: "Synthetic Auxiliary",
    description: "",
    iconFilePath: "",
    theme: { main: "#112233", sub: "#445566" },
    state: "active" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
  };
  return new AuxiliarySessionService({
    ...deps,
    /** 検証に不要な競合は作らず、保存の本体を実行する。 */
    runProviderRuntimeOperationExclusive: async (operation) =>
      await operation(),
    /** テストは宛先を明示するので、直近値の解決を誤って使った場合は失敗する。 */
    resolveSessionLaunchSelection: async () => {
      throw new Error("Expected explicit Auxiliary runtime selection");
    },
    /** セッション作成に必要な固定候補だけを返す。 */
    listActiveCharacters: () => [character],
    /** Character のファイルは読まず、選択した ID の合成定義を返す。 */
    createCharacterRuntimeSnapshot: (characterId) => ({
      characterId,
      name: character.name,
      description: character.description,
      iconFilePath: character.iconFilePath,
      theme: character.theme,
      definitionMarkdown: "Synthetic Auxiliary",
      definitionSha256: "fixture",
      definitionByteSize: 19,
      snapshotAt: character.createdAt,
    }),
  });
}
