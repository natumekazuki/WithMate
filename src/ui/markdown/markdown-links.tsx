import {
  useContext,
  type ComponentPropsWithoutRef,
  type MouseEvent,
} from "react";
import { defaultUrlTransform, type UrlTransform } from "react-markdown";

import { getWithMateApi } from "../../app/renderer-withmate-api.js";
import { toLocalFileUrl } from "../local-file-url.js";
import { showOpenPathFeedback } from "../../file-explorer/open-path-result.js";
import type {
  MarkdownLinkContextMenuRequest,
  MarkdownLinkContextMenuResult,
} from "../../../src-shared/window/markdown-link-context-menu.js";
import type { OpenPathResult } from "../../../src-shared/window/withmate-window-types.js";
import type { WithMateWindowApi } from "../../../src-shared/ipc/withmate-window-api.js";
import { isSupportedExternalUrlScheme } from "../../../src-shared/window/external-link-scheme.js";
import { MarkdownRenderContext } from "./markdown-context.js";
import { resolveMarkdownImageTarget } from "./image-resource-source.js";
import { markdownFileFailure } from "./markdown-file-feedback.js";
import {
  isWithMateLink,
  type WithMateOpenLinkResult,
} from "../../../src-shared/window/withmate-open-link.js";

declare global {
  /** 通常とPRのpreloadが共通で公開する、保存対象を表示する専用の入口。 */
  interface Window {
    withmateOpenLink?: (target: string) => Promise<WithMateOpenLinkResult>;
    withmateMarkdownLinkContextMenu?: ShowMarkdownLinkContextMenu;
    withmateOpenMarkdownPath?: (target: string) => Promise<OpenPathResult>;
  }
}

/** ドライブやUNCの判別に使う区切りだけを復号し、他のURLエンコードは残す。 */
function decodeEncodedWindowsPathSeparators(target: string): string {
  return target.replace(/%5c/gi, "\\");
}
/** ドライブ直下のパスと、サーバー・共有名のあるバックスラッシュ形式のUNCを判定する。 */
function isWindowsAbsolutePathTarget(target: string): boolean {
  const normalizedTarget = decodeEncodedWindowsPathSeparators(target);
  return (
    /^[a-zA-Z]:[\\/]/.test(normalizedTarget) ||
    /^\\\\[^\\]+\\[^\\]+/.test(normalizedTarget)
  );
}
/** Windowsの絶対パスはスキーム扱いしない。 */
function markdownLinkScheme(target: string): string | undefined {
  return isWindowsAbsolutePathTarget(target)
    ? undefined
    : /^([a-z][a-z0-9+.-]*):/i.exec(target)?.[1].toLowerCase();
}

/** 外部リンクに文書のファイル解決起点を渡さないための判定。 */
function isExternalMarkdownLink(target: string): boolean {
  return (
    target.startsWith("//") ||
    isSupportedExternalUrlScheme(markdownLinkScheme(target) ?? "")
  );
}
/** 相対参照やページ内アンカーを残し、許可外の明示スキームを拒む。 */
export function isAllowedMarkdownHref(target: string): boolean {
  if (
    !target ||
    target.startsWith("#") ||
    target.startsWith("//") ||
    isWindowsAbsolutePathTarget(target) ||
    isWithMateLink(target)
  )
    return true;
  const scheme = markdownLinkScheme(target);
  return !scheme || scheme === "file" || isSupportedExternalUrlScheme(scheme);
}
/** リンクの許可リストではなく、画像の直接読込・ローカル解決の分類で表示可否を決める。 */
function isAllowedMarkdownImageSource(target: string): boolean {
  return resolveMarkdownImageTarget(target).kind !== "unsupported";
}
/** セッションのファイル解決を経由せず画像URLを直接使えるかを判定する。 */
export function isDirectMarkdownImageSource(target: string): boolean {
  return resolveMarkdownImageTarget(target).kind === "external";
}
/** file・画像data・Blob URLは優先読込の対象とし、リモート画像とは区別する。 */
export function shouldLoadMarkdownImageEagerly(target: string): boolean {
  return /^(?:file:|data:image\/|blob:)/i.test(target);
}
/** 属性ごとの許可規則を適用し、Windows画像パスだけをfile URLに、`//` 参照をHTTPSへ正規化する。 */
export const markdownUrlTransform: UrlTransform = (url, key) => {
  if (key === "src") {
    if (!isAllowedMarkdownImageSource(url)) return "";
    if (url.startsWith("//")) return `https:${url}`;
    return isWindowsAbsolutePathTarget(url)
      ? toLocalFileUrl(decodeEncodedWindowsPathSeparators(url))
      : url;
  }
  if (key !== "href") return defaultUrlTransform(url);
  if (!isAllowedMarkdownHref(url)) return "";
  return url.startsWith("//") ? `https:${url}` : url;
};

/** ファイルプレビュー専用の preload からも利用する、リンクを開くための最小 API。 */
type MarkdownPathApi = Pick<
  WithMateWindowApi,
  "openPath" | "openSessionFilePreviewWindow"
>;

/** 表示先の選択だけを共通化し、セッションの基準リソースの検証は既存のプレビューAPIに任せる。 */
async function dispatchMarkdownPathTarget(
  target: string,
  fileContext?: MarkdownLinkContextMenuRequest["fileContext"],
  api?: MarkdownPathApi | null,
) {
  const external = isExternalMarkdownLink(target);
  if (!isWithMateLink(target)) {
    if (fileContext && !external) {
      if (api)
        return api.openSessionFilePreviewWindow({
          kind: "link",
          ...fileContext,
          target,
        });
    } else if (
      external ||
      markdownLinkScheme(target) === "file" ||
      isWindowsAbsolutePathTarget(target) ||
      target.startsWith("/")
    ) {
      const openPath = window.withmateOpenMarkdownPath ?? api?.openPath;
      if (openPath) return openPath(target);
    } else {
      return {
        status: "failed" as const,
        message: "No base path is available for this relative link.",
      };
    }
  }
  return {
    status: "failed" as const,
    message: "The link could not be opened.",
  };
}

/** 呼び出し元の表示方法にかかわらず、同じファイル操作の失敗を同じ案内にする。 */
export async function openMarkdownPathTarget(
  target: string,
  fileContext?: MarkdownLinkContextMenuRequest["fileContext"],
  api: MarkdownPathApi | null = getWithMateApi(),
) {
  const fallback = "The link could not be opened.";
  try {
    const result = await dispatchMarkdownPathTarget(target, fileContext, api);
    if (result.status === "opened") return result;
    return {
      ...result,
      message: markdownFileFailure(result.message, fallback),
    };
  } catch (error) {
    return {
      status: "failed" as const,
      message: markdownFileFailure(error, fallback),
    };
  }
}

/** 内部リンクを外部へ流さず、ファイル参照は文書に紐付いた解決起点から開く。 */
export function openMarkdownLink(
  target: string,
  onOpenPath?: (target: string) => void,
  fileContext?: MarkdownLinkContextMenuRequest["fileContext"],
): void {
  if (isWithMateLink(target)) {
    const open = window.withmateOpenLink;
    if (!open) {
      showOpenPathFeedback("WithMate links can only be opened in the app.");
    } else {
      void open(target).then(
        (result) => {
          if (result.status === "failed") showOpenPathFeedback(result.message);
        },
        () => showOpenPathFeedback("The WithMate link could not be opened."),
      );
    }
    return;
  }
  if (onOpenPath) {
    onOpenPath(target);
    return;
  }
  void openMarkdownPathTarget(target, fileContext).then((result) => {
    if (result.status !== "opened") showOpenPathFeedback(result.message);
  });
}
/** 有効な主ボタンクリックの参照を復号せずに開き、ページ内アンカーはブラウザーの既定動作に任せる。 */
export function handleMarkdownLinkClick(
  event: Pick<
    MouseEvent<HTMLAnchorElement>,
    "button" | "defaultPrevented" | "preventDefault"
  >,
  target: string,
  onOpenPath?: (target: string) => void,
  fileContext?: MarkdownLinkContextMenuRequest["fileContext"],
): void {
  if (
    !target ||
    target.startsWith("#") ||
    !isAllowedMarkdownHref(target) ||
    event.defaultPrevented ||
    event.button !== 0
  )
    return;
  event.preventDefault();
  openMarkdownLink(target, onOpenPath, fileContext);
}
/** ポインター位置またはアンカー位置からメニューを配置するために必要なイベント情報。 */
type MarkdownLinkContextMenuEvent = {
  clientX: number;
  clientY: number;
  currentTarget: {
    /** キーボード起点のメニューを置くアンカーの左端と下端を返す。 */
    getBoundingClientRect(): Pick<DOMRect, "bottom" | "left">;
  };
  /** 専用メニューを開く場合にブラウザー標準のメニューを抑止する。 */
  preventDefault(): void;
};
/** 元のリンク先と表示座標を受け取り、コピー等のメニュー操作結果を返す境界。 */
type ShowMarkdownLinkContextMenu = (
  request: MarkdownLinkContextMenuRequest,
) => Promise<MarkdownLinkContextMenuResult>;
/** ページ内アンカー等を除き、変換しない参照とセッション文脈を専用メニューへ渡す。失敗は結果に変換する。 */
export async function handleMarkdownLinkContextMenu(
  event: MarkdownLinkContextMenuEvent,
  target: string,
  showContextMenu?: ShowMarkdownLinkContextMenu,
  fileContext?: MarkdownLinkContextMenuRequest["fileContext"],
): Promise<MarkdownLinkContextMenuResult | null> {
  if (!target || target.startsWith("#") || !isAllowedMarkdownHref(target))
    return null;
  const showMenu =
    showContextMenu ??
    window.withmateMarkdownLinkContextMenu ??
    getWithMateApi()?.showMarkdownLinkContextMenu;
  if (!showMenu) return null;
  const anchorRect = event.currentTarget.getBoundingClientRect();
  const keyboardTriggered = event.clientX === 0 && event.clientY === 0;
  const point = keyboardTriggered
    ? {
        x: Math.max(0, Math.round(anchorRect.left)),
        y: Math.max(0, Math.round(anchorRect.bottom)),
      }
    : {
        x: Math.max(0, Math.round(event.clientX)),
        y: Math.max(0, Math.round(event.clientY)),
      };
  event.preventDefault();
  try {
    return await showMenu({
      target,
      point,
      ...(fileContext &&
      !isWithMateLink(target) &&
      !isExternalMarkdownLink(target)
        ? { fileContext }
        : {}),
    });
  } catch (error) {
    return {
      status: "failed",
      message: markdownFileFailure(error, "Could not open the link menu."),
    };
  }
}
/** アンカーの表示属性を維持し、参照を開く操作とメニューの確定結果を描画側の文脈につなぐ。 */
export function MarkdownLink({
  children,
  href,
  node,
  ...props
}: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  const { onOpenPath, linkFileContext, onLinkContextMenuResult } = useContext(
    MarkdownRenderContext,
  );
  const target = href?.trim() ?? "";
  return (
    <a
      {...props}
      href={href}
      onClick={(event) =>
        handleMarkdownLinkClick(event, target, onOpenPath, linkFileContext)
      }
      onAuxClick={
        isWithMateLink(target) ? (event) => event.preventDefault() : undefined
      }
      onContextMenu={(event) => {
        void handleMarkdownLinkContextMenu(
          event,
          target,
          undefined,
          linkFileContext,
        ).then((result) => {
          if (result && result.status !== "dismissed")
            onLinkContextMenuResult?.(result);
        });
      }}
    >
      {children}
    </a>
  );
}
