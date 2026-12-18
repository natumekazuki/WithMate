import { useContext, useEffect, useMemo, useState } from "react";
import type { MarkdownLinkContextMenuRequest } from "../../../src-shared/window/markdown-link-context-menu.js";
import type { HtmlPreviewSource } from "../../../src-shared/window/html-preview.js";
import { getWithMateApi } from "../../app/renderer-withmate-api.js";
import { HtmlPreview } from "../html-preview/HtmlPreview.js";
import { LoadingIndicator } from "../loading-indicator.js";
import { MarkdownRenderContext } from "./markdown-context.js";
import { markdownFileFailure } from "./markdown-file-feedback.js";
import {
  MarkdownFilePreviewFrame,
  type MarkdownFilePreviewProps,
} from "./MarkdownFilePreviewFrame.js";

/** 読込結果を対象ファイル・セッション文脈・再読込世代のキーに結び付ける。 */
type PreviewState = {
  key: string;
  html?: string;
  fileName?: string;
  error?: string;
};

/** セッション文脈があるHTML・HTMリンクを読み込み、現在の要求に対応する本文やエラーを表示する。 */
export function MarkdownHtmlPreview({
  path,
  href,
  title,
  children,
  sourceAttributes,
}: MarkdownFilePreviewProps) {
  const { linkFileContext, onFind } = useContext(MarkdownRenderContext);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<PreviewState | null>(null);
  const contextKey = JSON.stringify(linkFileContext);
  const fileContext = useMemo<MarkdownLinkContextMenuRequest["fileContext"]>(
    () => (contextKey === undefined ? undefined : JSON.parse(contextKey)),
    [contextKey],
  );
  const key = JSON.stringify([contextKey, path, revision]);
  const source = useMemo<HtmlPreviewSource>(
    () => ({ kind: "link", request: { ...fileContext!, target: path } }),
    [fileContext, path],
  );
  const current = state?.key === key ? state : null;
  let filePath = path;
  if (/^file:/iu.test(path)) {
    filePath = decodeURIComponent(new URL(path).pathname);
  }
  const unsupported = !/\.html?$/iu.test(filePath);
  const unavailable = unsupported
    ? "Only HTML files (.html or .htm) can be previewed."
    : !linkFileContext
      ? "No file source is available for this preview."
      : null;

  useEffect(() => {
    if (unavailable) return;
    let canceled = false;
    const api = getWithMateApi();
    if (!api) {
      setState({ key, error: "HTML preview is unavailable." });
      return;
    }
    void api.readSessionHtmlPreview({ ...fileContext!, target: path }).then(
      (result) => {
        if (!canceled) setState({ key, ...result });
      },
      (error: unknown) => {
        if (!canceled)
          setState({
            key,
            error: markdownFileFailure(
              error,
              "The HTML file could not be read.",
            ),
          });
      },
    );
    return () => {
      canceled = true;
    };
  }, [key, fileContext, path, unavailable]);

  const error = unavailable ?? current?.error;
  const loading = !error && current?.html === undefined;
  return (
    <MarkdownFilePreviewFrame
      path={path}
      href={href}
      title={title}
      link={children}
      format="HTML"
      sourceAttributes={sourceAttributes}
      loading={loading}
      reloading={loading && revision > 0}
      onReload={
        unavailable ? undefined : () => setRevision((value) => value + 1)
      }
    >
      {error ? (
        <span className="message-file-preview-placeholder" role="alert">
          {error}
        </span>
      ) : current?.html !== undefined ? (
        <HtmlPreview
          html={current.html}
          source={source}
          title={title || current.fileName || path}
          onFind={onFind}
        />
      ) : (
        <span className="message-file-preview-placeholder">
          <LoadingIndicator label="Loading HTML preview" />
        </span>
      )}
    </MarkdownFilePreviewFrame>
  );
}
