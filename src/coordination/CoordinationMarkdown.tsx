import { useMemo } from "react";
import {
  MessageRichText,
  type MessageViewMode,
} from "../ui/markdown/MessageRichText.js";

/** 渡された文書の所属だけを使い、表示先の Session のファイルを代わりに解決しない。 */
export function CoordinationMarkdown({
  text,
  ownerSessionId,
  displayMode,
}: {
  text: string;
  ownerSessionId?: string;
  displayMode?: MessageViewMode;
}) {
  const fileContext = useMemo(
    () => (ownerSessionId ? { sessionId: ownerSessionId } : undefined),
    [ownerSessionId],
  );
  return (
    <MessageRichText
      text={text}
      displayMode={displayMode}
      markdownLinkFileContext={fileContext}
    />
  );
}
