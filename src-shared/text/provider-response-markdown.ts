import type { Root } from "mdast";
import type { Plugin } from "unified";
import type {} from "remark-parse";

import {
  assistantFileReferencesFromMarkdown,
  assistantFileReferencesSyntax,
} from "./assistant-file-references.js";
import { OPERATING_POLICY_PROVIDERS } from "../session/session-operating-policy.js";

/** 登録 Provider の応答だけにプレビューを適用し、Codex 固有構文は Codex に残す。 */
export function providerResponseMarkdownExtensions(provider?: string) {
  if (OPERATING_POLICY_PROVIDERS.some((id) => id === provider)) {
    return {
      extensions: [assistantFileReferencesSyntax(provider === "codex")],
      mdastExtensions: [assistantFileReferencesFromMarkdown()],
    };
  }
  return { extensions: [], mdastExtensions: [] };
}

/** remarkに処理系固有の拡張を追加し、呼び出し元が登録済みの拡張は残す。 */
export const remarkProviderResponse: Plugin<[string?], Root> = function (
  provider,
) {
  const data = this.data();
  const extensions = providerResponseMarkdownExtensions(provider);
  (data.micromarkExtensions ??= []).push(...extensions.extensions);
  (data.fromMarkdownExtensions ??= []).push(...extensions.mdastExtensions);
};
