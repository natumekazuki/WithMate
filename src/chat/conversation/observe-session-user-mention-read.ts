import type {
  SessionUserMentionWindowApi,
  UnreadSessionUserMention,
} from "../../../src-shared/session/session-user-mention.js";
import {
  hasActiveWindowModal,
  observeWindowModalState,
} from "../../ui/window-modal-state.js";

/** 単一会話内の未読メンション一覧を取得し、可視確認できた分だけを既読にする API。 */
export type SessionUserMentionReadApi = Required<
  Pick<
    SessionUserMentionWindowApi,
    | "getSessionUnreadUserMentions"
    | "markSessionUserMentionRead"
    | "subscribeUserMentionsChanged"
  >
>;

const HIDDEN_ANCESTOR_SELECTOR = '[inert], [hidden], [aria-hidden="true"]';
const EXCLUDED_CONTENT_SELECTOR = [
  ".message-inline-content",
  ".session-outbound-inline",
  ".session-outbound",
  ".live-approval-card",
  ".live-elicitation-card",
  ".elicitation-records",
  ".coordination-notice",
  ".session-run-failure",
  ".artifact-shell",
  ".artifact-block",
  ".message-collapsed-preview",
  ".message-image-loading",
  ".message-image-error",
  ".message-mermaid-controls",
  ".message-mermaid-error",
  ".message-code-block-actions",
  ".message-file-preview-auxiliary",
  "[data-pending-message-body]",
].join(", ");
const MEDIA_BODY_SELECTOR = "img, svg, hr, video, canvas";

/** 画像が読込未完・失敗の代替表示ではなく、実際に表示可能な状態かを既存の DOM・要素状態から判定する。 */
function isReadyImageElement(image: HTMLImageElement): boolean {
  if (!image.getAttribute("src")?.trim() || !image.complete) {
    return false;
  }
  const shell = image.closest(".message-image-shell");
  if (shell) {
    if (
      shell.getAttribute("aria-busy") === "true" ||
      shell.classList.contains("is-resolving") ||
      shell.querySelector(".message-image-loading, .message-image-error")
    ) {
      return false;
    }
    const trigger = image.closest<HTMLButtonElement>(".message-image-trigger");
    if (trigger) {
      return !trigger.disabled;
    }
  }
  return image.naturalWidth > 0;
}

/** 対象矩形が一覧の表示領域およびウィンドウ可視範囲と面積を持って重なるかを判定する。 */
function isRectVisibleInViewport(
  bounds: Pick<
    DOMRect,
    "top" | "bottom" | "left" | "right" | "width" | "height"
  >,
  viewport: Pick<
    DOMRect,
    "top" | "bottom" | "left" | "right" | "width" | "height"
  >,
  win: Window,
): boolean {
  return !(
    bounds.width <= 0 ||
    bounds.height <= 0 ||
    viewport.width <= 0 ||
    viewport.height <= 0 ||
    Math.min(bounds.bottom, viewport.bottom, win.innerHeight) <=
      Math.max(bounds.top, viewport.top, 0) ||
    Math.min(bounds.right, viewport.right, win.innerWidth) <=
      Math.max(bounds.left, viewport.left, 0)
  );
}

/** 矩形が空でない有効な面積を持つかを返す。 */
function hasNonZeroRect(
  rect: Pick<DOMRect, "width" | "height"> | null | undefined,
): rect is DOMRect {
  return Boolean(rect && rect.width > 0 && rect.height > 0);
}

/** 挿入カード等を除いた応答本文テキストの描画矩形が可視領域と交差するかを判定する。 */
function isTextNodeVisibleInFragment(
  node: Text,
  fragment: HTMLElement,
  fragmentContainsExcluded: boolean,
  viewport: DOMRect,
  win: Window,
): boolean {
  const doc = fragment.ownerDocument;
  if (typeof doc.createRange === "function") {
    const range = doc.createRange();
    range.selectNodeContents(node);
    const hasRangeGeometry =
      typeof range.getClientRects === "function" ||
      typeof range.getBoundingClientRect === "function";
    if (hasRangeGeometry) {
      const clientRects =
        typeof range.getClientRects === "function"
          ? [...range.getClientRects()].filter(hasNonZeroRect)
          : [];
      if (clientRects.length > 0) {
        return clientRects.some((rect) =>
          isRectVisibleInViewport(rect, viewport, win),
        );
      }
      const bounding =
        typeof range.getBoundingClientRect === "function"
          ? range.getBoundingClientRect()
          : null;
      return (
        hasNonZeroRect(bounding) &&
        isRectVisibleInViewport(bounding, viewport, win)
      );
    }
  }
  // Range の矩形 API を持たない環境（JSDOM 等）のみ、コード枠 <pre> や除外要素を跨がずに近接する本文要素の矩形で判定する。
  let current: Element | null = node.parentElement;
  while (current) {
    if (current !== node.parentElement && current.tagName === "PRE") {
      break;
    }
    if (current === fragment && fragmentContainsExcluded) {
      break;
    }
    if (
      current !== fragment &&
      current.querySelector(EXCLUDED_CONTENT_SELECTOR)
    ) {
      break;
    }
    const rect = current.getBoundingClientRect();
    if (hasNonZeroRect(rect)) {
      return isRectVisibleInViewport(rect, viewport, win);
    }
    if (current === fragment) break;
    current = current.parentElement;
  }
  return false;
}

/** 応答本文フラグメント内の実本文（テキスト・コード・画像等）が可視領域にあるかを判定する。 */
function isFragmentBodyVisible(
  fragment: HTMLElement,
  viewport: DOMRect,
  win: Window,
): boolean {
  const doc = fragment.ownerDocument;
  const fragmentContainsExcluded = Boolean(
    fragment.querySelector(EXCLUDED_CONTENT_SELECTOR),
  );
  const showText =
    typeof NodeFilter !== "undefined" ? NodeFilter.SHOW_TEXT : 0x4;
  const walker = doc.createTreeWalker(fragment, showText);
  let node = walker.nextNode();
  while (node) {
    if (node.textContent?.trim()) {
      const parent = node.parentElement;
      if (
        parent &&
        !parent.closest(EXCLUDED_CONTENT_SELECTOR) &&
        !parent.closest(HIDDEN_ANCESTOR_SELECTOR) &&
        isTextNodeVisibleInFragment(
          node as Text,
          fragment,
          fragmentContainsExcluded,
          viewport,
          win,
        )
      ) {
        return true;
      }
    }
    node = walker.nextNode();
  }
  for (const media of fragment.querySelectorAll<Element>(MEDIA_BODY_SELECTOR)) {
    if (
      media.tagName === "IMG" &&
      !isReadyImageElement(media as HTMLImageElement)
    ) {
      continue;
    }
    if (
      !media.closest(EXCLUDED_CONTENT_SELECTOR) &&
      !media.closest(HIDDEN_ANCESTOR_SELECTOR) &&
      !media.querySelector(EXCLUDED_CONTENT_SELECTOR) &&
      isRectVisibleInViewport(media.getBoundingClientRect(), viewport, win)
    ) {
      return true;
    }
  }
  return false;
}

/** フォーカス中の可視一覧に、保存済み該当返信の確定本文そのものが表示されているかを判定する。 */
export function isConfirmedAssistantBodyVisible(input: {
  list: HTMLElement;
  assistantMessageIndexes: ReadonlyMap<number, number>;
  assistantMessageSeq: number;
}): boolean {
  const { list, assistantMessageIndexes, assistantMessageSeq } = input;
  const doc = list.ownerDocument;
  const win = doc.defaultView;
  if (
    !win ||
    !doc.hasFocus() ||
    doc.visibilityState !== "visible" ||
    hasActiveWindowModal(doc) ||
    list.closest(HIDDEN_ANCESTOR_SELECTOR)
  ) {
    return false;
  }
  const viewport = list.getBoundingClientRect();
  if (viewport.width <= 0 || viewport.height <= 0) return false;
  const index = assistantMessageIndexes.get(assistantMessageSeq);
  if (index === undefined) return false;
  const row = list.querySelector<HTMLElement>(
    `.session-message-virtual-row[data-index="${index}"]`,
  );
  if (
    !row ||
    row.closest(HIDDEN_ANCESTOR_SELECTOR) ||
    row.querySelector("[data-pending-message-body]")
  ) {
    return false;
  }
  const body = row.querySelector<HTMLElement>(
    '[data-message-body="true"]:not([data-pending-message-body])',
  );
  if (
    !body ||
    body.querySelector(":scope > .message-collapsed-preview") ||
    body.closest(".is-collapsed:not(.is-find-temporary-expanded)")
  ) {
    return false;
  }
  const fragments = body.querySelectorAll<HTMLElement>(
    ".message-body.rich-text",
  );
  for (const fragment of fragments) {
    if (
      !fragment.closest(EXCLUDED_CONTENT_SELECTOR) &&
      !fragment.closest(HIDDEN_ANCESTOR_SELECTOR) &&
      isFragmentBodyVisible(fragment, viewport, win)
    ) {
      return true;
    }
  }
  return false;
}

/** 同一会話内の複数未読メンションを個別に監視し、前面のチャットで確定本文が見えた分だけ既読にする。 */
export function observeSessionUserMentionRead(input: {
  api: SessionUserMentionReadApi;
  sessionId: string;
  incarnationId?: string;
  list: HTMLElement;
  assistantMessageIndexes: ReadonlyMap<number, number>;
  visibleTarget?: { seq: number; onVisible: () => void };
}): () => void {
  const {
    api,
    sessionId,
    incarnationId,
    list,
    assistantMessageIndexes,
    visibleTarget,
  } = input;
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
      if (visibleTarget && mention.assistantMessageSeq !== visibleTarget.seq)
        continue;
      if (
        incarnationId !== undefined &&
        mention.incarnationId !== incarnationId
      )
        continue;
      if (pendingTurnIds.has(mention.turnId)) continue;
      if (
        !isConfirmedAssistantBodyVisible({
          list,
          assistantMessageIndexes,
          assistantMessageSeq: mention.assistantMessageSeq,
        })
      )
        continue;
      const { turnId, incarnationId: targetIncarnationId } = mention;
      pendingTurnIds.add(turnId);
      visibleTarget?.onVisible();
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
  /** 読み込まれた画像が表示可能になったタイミングで可視判定を再実行する。 */
  const handleMediaLoad = (event: Event) => {
    const target = event.target as { tagName?: string } | null;
    if (target?.tagName === "IMG") {
      schedule();
    }
  };
  const unsubscribeModal = observeWindowModalState(document, (modalActive) => {
    if (!modalActive) {
      schedule();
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
      "inert",
      "aria-hidden",
      "aria-busy",
      "disabled",
      "class",
      "data-index",
      "data-message-body",
      "data-pending-message-body",
    ],
  });
  const resize = new window.ResizeObserver(schedule);
  resize.observe(list);
  list.addEventListener("scroll", schedule, { passive: true });
  list.addEventListener("load", handleMediaLoad, true);
  window.addEventListener("focus", refresh);
  window.addEventListener("resize", schedule);
  document.addEventListener("visibilitychange", schedule);
  refresh();

  return () => {
    active = false;
    unsubscribe();
    unsubscribeModal();
    mutation.disconnect();
    resize.disconnect();
    if (frame !== null) window.cancelAnimationFrame(frame);
    list.removeEventListener("scroll", schedule);
    list.removeEventListener("load", handleMediaLoad, true);
    window.removeEventListener("focus", refresh);
    window.removeEventListener("resize", schedule);
    document.removeEventListener("visibilitychange", schedule);
  };
}
