import type { ReactNode, Ref } from "react";

import { ButtonContent } from "../button-content.js";
import {
  PreviewColorContext,
  PreviewColorToggle,
  usePreviewColorMode,
} from "../preview-color-mode.js";
import { MarkdownLink } from "./markdown-links.js";
import type { MarkdownSourceAttributes } from "./markdown-source-ranges.js";

/** 原文のファイルリンクと、HTML・PDFプレビューで共用するリンク表示を受け渡す。 */
export type MarkdownFilePreviewProps = {
  path: string;
  href: string;
  title?: string;
  children: ReactNode;
  sourceAttributes?: MarkdownSourceAttributes;
};

/** 原文検索の範囲をヘッダーへ付け、元ファイルのリンクとプレビュー操作を本文と分けて表示する。 */
export function MarkdownFilePreviewFrame({
  path,
  href,
  title,
  link,
  format,
  loading,
  reloading,
  onReload,
  shellRef,
  children,
  sourceAttributes,
  headerActions,
}: Omit<MarkdownFilePreviewProps, "children"> & {
  link: ReactNode;
  format: "HTML" | "PDF";
  loading: boolean;
  reloading: boolean;
  onReload?: () => void;
  shellRef?: Ref<HTMLSpanElement>;
  children: ReactNode;
  headerActions?: ReactNode;
}) {
  const appearance = usePreviewColorMode();
  const reloadLabel = `Reload ${format} Preview`;
  return (
    <span
      ref={shellRef}
      className={`message-file-preview ${appearance.className}`}
      data-format={format.toLowerCase()}
      aria-label={title || `${format} Preview`}
    >
      <span {...sourceAttributes} className="message-file-preview-header">
        <span className="message-file-preview-header-actions">
          <span className="message-file-preview-auxiliary message-file-preview-controls">
            <PreviewColorToggle
              mode={appearance.mode}
              onToggle={appearance.toggle}
            />
          </span>
          {onReload ? (
            <span className="message-file-preview-auxiliary message-file-preview-controls">
              <button
                type="button"
                onClick={onReload}
                disabled={loading}
                aria-busy={reloading || undefined}
                aria-label={reloadLabel}
                title={reloadLabel}
              >
                <ButtonContent
                  busy={reloading}
                  busyLabel={`Reloading ${format} Preview`}
                >
                  <span aria-hidden="true">↻</span>
                </ButtonContent>
              </button>
            </span>
          ) : null}
          {headerActions}
        </span>
        <MarkdownLink href={href} title={path} aria-label={`Open ${path}`}>
          {link}
        </MarkdownLink>
      </span>
      <span
        className="message-file-preview-auxiliary message-file-preview-content"
        aria-label={`Embedded ${format}`}
        aria-busy={loading}
      >
        <PreviewColorContext.Provider value={appearance.mode}>
          {children}
        </PreviewColorContext.Provider>
      </span>
    </span>
  );
}
