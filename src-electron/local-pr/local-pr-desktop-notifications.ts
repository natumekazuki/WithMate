import { randomUUID } from "node:crypto";
import type { LocalPrWindowTarget } from "../../src-shared/local-pr/local-pr-contract.js";
import type {
  SessionTurnNotificationHandle,
  SessionTurnNotificationOptions,
} from "../session/session-turn-notification-service.js";
import { repositoryName } from "../../src-shared/local-pr/repository-labels.js";
import type { LocalPrChangeEvent } from "./local-pr-service.js";

/** 既存のデスクトップ通知基盤と、権限を追加しない閲覧経路への接続。 */
type NotificationDeps = {
  /** Windows で Electron のネイティブ通知が利用できる場合だけ true を返す。 */
  isSupported(): boolean;
  /** 既存の通知設定で作業の更新を通知できるか取得する。 */
  isEnabled(): Promise<boolean>;
  /** 保守やストレージの切替前のイベントか照合する。 */
  getGeneration(): object | null;
  /** 共通の Electron ネイティブ通知を作成する。 */
  create(
    options: SessionTurnNotificationOptions<never>,
  ): SessionTurnNotificationHandle;
  /** 元の Session に依存せず、クリックされた PR を共通画面で表示する。 */
  open(target: LocalPrWindowTarget): Promise<void>;
  /** 通知やクリック先の表示失敗を、保存結果と分けて記録する。 */
  logWarning(error: unknown): void;
};

/** 確定した初版と新版だけを、それぞれ一度ネイティブ通知に渡す。 */
export class LocalPrDesktopNotifications {
  private readonly handles = new Set<SessionTurnNotificationHandle>();

  /** 設定の取得、通知表示と閲覧 UI をテスト可能な境界として受け取る。 */
  constructor(private readonly deps: NotificationDeps) {}

  /** 再取得、下書き、未確定の保存結果からは通知を作らない。 */
  async notify(
    repositoryPath: string,
    event: LocalPrChangeEvent,
  ): Promise<void> {
    if (event.kind !== "created" && event.kind !== "submitted") return;
    try {
      const generation = this.deps.getGeneration();
      // 設定の応答後にも、通知元のストレージ世代が現在のものか確かめる。
      if (
        !generation ||
        !this.deps.isSupported() ||
        !(await this.deps.isEnabled()) ||
        generation !== this.deps.getGeneration()
      )
        return;
      const { id: prId, latestVersion } = event.pr;
      const target = { prId };
      const label = repositoryName(repositoryPath);
      const notification = this.deps.create({
        id: randomUUID(),
        groupId: "withmate-local-pr",
        title:
          event.kind === "created"
            ? "New Local Pull Request"
            : "Local Pull Request Updated",
        body: `${label}: ${event.pr.title} · Submission ${latestVersion}`,
      });
      // トーストが消えた後も、Windows の通知センターから同じ PR を開ける。
      notification.onClose((reason) => {
        if (reason !== "timedOut") this.handles.delete(notification);
      });
      notification.onFailed((error) => {
        this.handles.delete(notification);
        this.deps.logWarning(error);
      });
      notification.onClick(() => {
        // 保守前に表示した通知で、新しいストレージ世代の画面を開かない。
        if (
          !this.handles.delete(notification) ||
          generation !== this.deps.getGeneration()
        )
          return;
        void this.deps
          .open(target)
          .catch((error: unknown) => this.deps.logWarning(error));
      });
      this.handles.add(notification);
      try {
        notification.show();
      } catch (error) {
        // ネイティブ表示の同期例外でも参照を残さない。
        this.handles.delete(notification);
        throw error;
      }
    } catch (error) {
      // PR 自体はすでに保存済みであり、通知の失敗を操作失敗として返さない。
      this.deps.logWarning(error);
    }
  }

  /** DB 切替・終了時に、失効した参照への通知を取り下げる。 */
  close(): void {
    for (const notification of this.handles) {
      try {
        notification.close();
      } catch (error) {
        // 一つのネイティブ通知が閉じなくても、残りを解除する。
        this.deps.logWarning(error);
      }
    }
    this.handles.clear();
  }
}
