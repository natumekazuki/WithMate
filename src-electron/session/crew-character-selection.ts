import type {
  CharacterCatalogEntry,
  CharacterRuntimeSnapshot,
} from "../../src-shared/character/character-catalog.js";

/** 抽選に使う保存済みの Main の系譜と、補助会話で割り当て済みの Character。 */
export type CrewCharacterUsage = {
  mains: readonly {
    id: string;
    parentId: string | null;
    characterId: string | null;
  }[];
  auxiliaryCharacterIds: readonly string[];
};

/** 作成対象から見た Crew の利用状況と、最後まで避ける Character。 */
export type CrewCharacterRanking = {
  usage: CrewCharacterUsage;
  parentId: string;
  protectedCharacterIds: readonly string[];
};

/** どこかで重複する候補は最も避けたい割当先で順位を決め、最上位の候補だけを返す。 */
export function rankCrewCharacters(
  entries: readonly CharacterCatalogEntry[],
  { usage, parentId, protectedCharacterIds }: CrewCharacterRanking,
): CharacterCatalogEntry[] {
  const ranks = new Map(usage.auxiliaryCharacterIds.map((id) => [id, 1]));
  const mains = new Map(usage.mains.map((main) => [main.id, main]));
  const ancestors = new Map<string, number>();
  for (
    let id = mains.get(parentId)?.parentId;
    id && !ancestors.has(id) && id !== parentId;
    id = mains.get(id)?.parentId
  ) {
    ancestors.set(id, ancestors.size);
  }
  for (const main of usage.mains) {
    if (!main.characterId) continue;
    const distance = ancestors.get(main.id);
    const rank =
      main.id === parentId
        ? 3 + ancestors.size
        : distance === undefined
          ? 2
          : 2 + ancestors.size - distance;
    ranks.set(
      main.characterId,
      Math.max(ranks.get(main.characterId) ?? 0, rank),
    );
  }
  for (const id of protectedCharacterIds) ranks.set(id, 3 + ancestors.size);

  let bestRank = Infinity;
  let best: CharacterCatalogEntry[] = [];
  for (const entry of entries) {
    if (entry.state !== "active") continue;
    const rank = ranks.get(entry.id) ?? 0;
    if (rank < bestRank) {
      bestRank = rank;
      best = [];
    }
    if (rank === bestRank) best.push(entry);
  }
  return best;
}

/** 同じ優先順位内を等確率で抽選する。 */
function drawCrewCharacter(
  candidates: readonly CharacterCatalogEntry[],
  random: () => number = Math.random,
): CharacterCatalogEntry | undefined {
  if (!candidates.length) return undefined;
  const value = random();
  const index = Number.isFinite(value)
    ? Math.min(
        candidates.length - 1,
        Math.max(0, Math.floor(value * candidates.length)),
      )
    : 0;
  return candidates[index];
}

/** 定義欠落などでスナップショットを作れない候補は、この作成試行だけ除く。 */
export async function resolveCrewCharacter(
  entries: readonly CharacterCatalogEntry[],
  ranking: CrewCharacterRanking,
  snapshotFor: (
    id: string,
  ) =>
    CharacterRuntimeSnapshot | null | Promise<CharacterRuntimeSnapshot | null>,
  random?: () => number,
): Promise<{
  snapshot: CharacterRuntimeSnapshot;
  unavailableCharacterIds: ReadonlySet<string>;
} | null> {
  const unavailableCharacterIds = new Set<string>();
  let remaining = entries;
  for (;;) {
    const selected = drawCrewCharacter(
      rankCrewCharacters(remaining, ranking),
      random,
    );
    if (!selected) return null;
    const snapshot = await snapshotFor(selected.id);
    if (snapshot?.characterId === selected.id) {
      return { snapshot, unavailableCharacterIds };
    }
    unavailableCharacterIds.add(selected.id);
    remaining = remaining.filter((entry) => entry.id !== selected.id);
  }
}
