import type { SessionCommandResult } from "../../src-shared/session/session-command.js";
import type {
  SessionCommandWindowItem,
  SessionCommandWindowPage,
} from "../../src-shared/session/session-schedule-window-contract.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";

/** Home からの単件コマンド読取に必要な既存のストア操作。 */
export type HomeCommandDetailReadStore = {
  /** 指定個体・実行 ID の最新スナップショットを読む。 */
  get(
    actor: { target: SessionTarget; turnId: null },
    executionId: string,
  ): Promise<SessionCommandResult> | SessionCommandResult;
  /** 指定個体の待機順位付き実行ページを読む。 */
  list(
    target?: SessionTarget,
    search?: string,
    offset?: number,
  ): Promise<SessionCommandWindowPage> | SessionCommandWindowPage;
};

const MAX_WAITING_LOOKUP_ATTEMPTS = 2;

/**
 * 既存の単件 get と対象別 list を組み合わせて 1 実行の最新状態と待機順位を取得する。
 * ページ探索中に先行取消や状態遷移で対象を取りこぼした場合は get から読み直し、古い waiting を返さない。
 */
export async function readHomeCommandRunItem(
  store: HomeCommandDetailReadStore,
  target: SessionTarget,
  executionId: string,
  assertActive?: () => void,
): Promise<SessionCommandWindowItem> {
  const actor = { target, turnId: null } as const;
  let latest: SessionCommandResult | null = null;

  for (let attempt = 0; attempt < MAX_WAITING_LOOKUP_ATTEMPTS; attempt += 1) {
    const result = await store.get(actor, executionId);
    assertActive?.();
    latest = result;
    if (result.state !== "waiting") {
      return { result, waitingPosition: null };
    }

    let offset: number | null = 0;
    while (offset !== null) {
      const page = await store.list(target, "", offset);
      assertActive?.();
      const match = page.items.find(
        (item) => item.result.executionId === executionId,
      );
      if (match) {
        return match;
      }
      if (
        page.items.some(
          (item) =>
            item.result.state !== "running" &&
            item.result.state !== "stopping" &&
            item.result.state !== "waiting",
        )
      ) {
        break;
      }
      offset = page.nextOffset;
    }
  }

  // 再探索後も一致しなかった場合は直近の保存状態を読み直して古い waiting を返さない。
  const finalResult = await store.get(actor, executionId);
  assertActive?.();
  return { result: finalResult ?? latest!, waitingPosition: null };
}
