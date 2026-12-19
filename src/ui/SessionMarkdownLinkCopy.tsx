import { useState } from "react";
import {
  formatSessionMarkdownLink,
  type SessionOpenLinkTarget,
} from "../../src-shared/window/withmate-open-link.js";
import { showOpenPathFeedback } from "../file-explorer/open-path-result.js";

/** 保存された個体を指す Markdown だけをコピーし、会話の選択や既読状態は変えない。 */
export async function copySessionMarkdownLink(
  title: string,
  kind: SessionOpenLinkTarget["sessionKind"],
  id: string,
  incarnationId: string,
) {
  try {
    await navigator.clipboard.writeText(
      formatSessionMarkdownLink(title, kind, id, incarnationId),
    );
    return true;
  } catch {
    showOpenPathFeedback("Session link could not be copied.");
    return false;
  }
}

/** 会話を開くボタンとは別に、同じフォーマッターの共有操作を提供する。 */
export function SessionMarkdownLinkCopy({
  title,
  kind,
  id,
  incarnationId,
  className = "session-link-copy",
}: {
  title: string;
  kind: SessionOpenLinkTarget["sessionKind"];
  id: string;
  incarnationId?: string;
  className?: string;
}) {
  const [copiedIdentity, setCopiedIdentity] = useState<string>();
  if (!incarnationId) return null;
  const identity = JSON.stringify([id, incarnationId, title]);
  return (
    <>
      <button
        type="button"
        className={className}
        aria-label="Copy Markdown Link"
        title="Copy Markdown Link"
        onClick={async () => {
          setCopiedIdentity(undefined);
          if (await copySessionMarkdownLink(title, kind, id, incarnationId))
            setCopiedIdentity(identity);
        }}
      >
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          focusable="false"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M8.5 15.5H7A2.5 2.5 0 0 1 4.5 13V7A2.5 2.5 0 0 1 7 4.5h6A2.5 2.5 0 0 1 15.5 7v1.5" />
          <rect x="8.5" y="8.5" width="11" height="11" rx="3" />
        </svg>
      </button>
      <span className="sr-only" role="status">
        {copiedIdentity === identity ? "Copied" : ""}
      </span>
    </>
  );
}
