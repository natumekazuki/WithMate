import { randomUUID } from "node:crypto";
import { CreateElicitationRequest } from "@agentclientprotocol/sdk/unstable";
import type {
  LiveElicitationField,
  LiveElicitationRequest,
} from "../../../src-shared/session/runtime-state.js";
import { buildLiveElicitationFieldFromMcpSchema } from "../mcp-elicitation.js";

/** 表示可能な ACP form/URL だけを共通の GUI に写し、解釈できない要求を半分だけ表示しない。 */
export function antigravityElicitation(
  request: CreateElicitationRequest,
): LiveElicitationRequest | null {
  const base = {
    requestId: randomUUID(),
    provider: "antigravity",
    message: request.message,
    blocking: true,
  };
  if (CreateElicitationRequest.isForm(request)) {
    // フィールド名と必須項目は native schema から保持する。
    const { properties, required } = request.requestedSchema;
    const requiredFields = new Set(required ?? []);
    const fields: LiveElicitationField[] = [];
    for (const [name, schema] of Object.entries(properties ?? {})) {
      const field = buildLiveElicitationFieldFromMcpSchema(
        name,
        schema,
        requiredFields.has(name),
      );
      if (!field) return null;
      fields.push(field);
      requiredFields.delete(name);
    }
    return requiredFields.size ? null : { ...base, mode: "form", fields };
  }
  if (CreateElicitationRequest.isUrl(request) && URL.canParse(request.url)) {
    // 既存ブラウザーで開く操作は、利用者が選んだ許可済み Web URL に限る。
    const url = new URL(request.url);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return null;
    return { ...base, mode: "url", url: request.url, fields: [] };
  }
  return null;
}
