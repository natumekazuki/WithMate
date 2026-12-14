import type {
  SessionUserMentionWindowApi,
  UnreadSessionUserMention,
} from "../../../src-shared/session/session-user-mention.js";
import { isConfirmedAssistantMessageVisible } from "./observe-session-result-read.js";

/** 単一会話内の未読メンション一覧を取得し、可視確認できた分だけを既読にする API。 */
export type SessionUserMentionReadApi = Required<
  Pick<
    SessionUserMentionWindowApi,
    | "getSessionUnreadUserMentions"
    | "markSessionUserMentionRead"
    | "subscribeUserMentionsChanged"
  >
>;

/** 同一会話内の複数未読メンションを個別に監視し、前面のチャットで確定本文が見えた分だけ既読にする。 */
export function observeSessionUserMentionRead(input: {
  api: SessionUserMentionReadApi;
  sessionId: string;
  incarnationId?: string;
  list: HTMLElement;
  assistantMessageIndexes: ReadonlyMap<number, number>;
}): () => void {
  const { api, sessionId, incarnationId, list, assistantMessageIndexes } =
    input;
  const document = list.ownerDocument;
  const window = document.defaultView!;
  let active = true;
  let revision = 0;
  let mentions: UnreadSessionUserMention[] = [];
  const pendingTurnIds = new Set<number>();
  let frame: number | null = null;

  /** 未読一覧のうち、今 viewport 内で確定本文が見えているものだけを個別に既読通知する。 */
  const check = () => {
    frame = null;
    if (!active || mentions.length === 0) return;
    for (const mention of [...mentions]) {
      if (
        incarnationId !== undefined &&
        mention.incarnationId !== incarnationId
      )
        continue;
      if (pendingTurnIds.has(mention.turnId)) continue;
      if (
        !isConfirmedAssistantMessageVisible({
          list,
          assistantMessageIndexes,
          assistantMessageSeq: mention.assistantMessageSeq,
          allowRunFailureFallback: false,
        })
      )
        continue;
      const { turnId, incarnationId: targetIncarnationId } = mention;
      pendingTurnIds.add(turnId);
      void api
        .markSessionUserMentionRead(sessionId, targetIncarnationId, turnId)
        .then((read) => {
          if (active && read) {
            mentions = mentions.filter(
              (entry) =>
                !(
                  entry.turnId === turnId &&
                  entry.incarnationId === targetIncarnationId
                ),
            );
          }
        })
        .catch((error: unknown) => {
          if (active)
            console.warn(
              "Session user mention read acknowledgement failed",
              error,
            );
        })
        .finally(() => {
          pendingTurnIds.delete(turnId);
          if (active && mentions.length > 0) schedule();
        });
    }
  };

  /** スクロールや DOM 変化をまとめ、可視判定をフレームごとに 1 回へ集約する。 */
  const schedule = () => {
    if (active && frame === null) frame = window.requestAnimationFrame(check);
  };

  /** 対象会話の最新未読メンション一覧を取得し直し、取得完了後に可視判定を予約する。 */
  const refresh = () => {
    const current = ++revision;
    void api
      .getSessionUnreadUserMentions(sessionId)
      .then((next) => {
        if (active && current === revision) {
          mentions = next;
          schedule();
        }
      })
      .catch((error: unknown) => {
        if (active && current === revision)
          console.warn("Unread user mentions could not be loaded", error);
      });
  };

  const unsubscribe = api.subscribeUserMentionsChanged((event) => {
    if (
      !event?.sessionIds ||
      event.sessionIds.length === 0 ||
      event.sessionIds.includes(sessionId)
    ) {
      refresh();
    }
  });
  const mutation = new window.MutationObserver(schedule);
  mutation.observe(list, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      "style",
      "hidden",
      "data-index",
      "data-result-details-ready",
      "data-message-body",
      "data-pending-message-body",
    ],
  });
  const resize = new window.ResizeObserver(schedule);
  resize.observe(list);
  list.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("focus", refresh);
  window.addEventListener("resize", schedule);
  document.addEventListener("visibilitychange", schedule);
  refresh();

  return () => {
    active = false;
    unsubscribe();
    mutation.disconnect();
    resize.disconnect();
    if (frame !== null) window.cancelAnimationFrame(frame);
    list.removeEventListener("scroll", schedule);
    window.removeEventListener("focus", refresh);
    window.removeEventListener("resize", schedule);
    document.removeEventListener("visibilitychange", schedule);
  };
}
