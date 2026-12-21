import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { GLOSSARY_RUNTIME_SCHEMA_VERSION } from "../../../src-shared/glossary/glossary-contract.js";
import {
  GLOSSARY_RUNTIME_OPERATION_PATHS,
  glossaryCheckoutSelectorSchema,
  glossaryOperationRequestSchemas,
  type GlossaryRuntimeOperation,
} from "../../../src-shared/glossary/glossary-operation-schema.js";
import {
  callGlossaryRuntime,
  type GlossaryRuntimeClientDeps,
} from "./withmate-glossary-runtime-client.js";

/** アダプター種別を MCP 側で固定したうえで、用語集クライアントに渡す接続設定。 */
export type GlossaryMcpRuntimeDeps = Omit<GlossaryRuntimeClientDeps, "adapter">;

/** 用語集の書き込み条件と結果不明時の確認方法を両入口で共有する。 */
export const GLOSSARY_WRITE_GUIDANCE =
  "Plain-text definitions. Create mode: explicit or proactive (bound, Skill + Settings allow, once/Turn; never switch to explicit). Update/delete: explicit user request + expectedRevision from read. Unknown write: reread first.";

/** セッションの有無によって異なる対象の指定方法を案内する。 */
export const GLOSSARY_MCP_SERVER_INSTRUCTIONS = `Use list_targets for the bound Session's authorized checkout only (default primary). Unbound: supply selector {kind:"repository",path:absolutePath}. ${GLOSSARY_WRITE_GUIDANCE}`;

/** 一覧取得の公開入力から内部の版を外し、対象未指定時は主チェックアウトを選ぶ。 */
const selectedInput = (schema: typeof glossaryOperationRequestSchemas.list) =>
  schema
    .omit({ schemaVersion: true, selector: true })
    .extend({
      selector: glossaryCheckoutSelectorSchema.default({ kind: "primary" }),
    })
    .strict();

/** 用語集ランタイムの要求から内部の版を除き、MCP 側の対象指定に合わせた公開スキーマ。 */
export const GLOSSARY_PUBLIC_INPUT_SCHEMAS = {
  list_targets: glossaryOperationRequestSchemas.list_targets.omit({
    schemaVersion: true,
  }),
  list: selectedInput(glossaryOperationRequestSchemas.list),
  search: glossaryOperationRequestSchemas.search
    .omit({ schemaVersion: true, selector: true })
    .extend({
      selector: glossaryCheckoutSelectorSchema.default({ kind: "primary" }),
    })
    .strict(),
  get: glossaryOperationRequestSchemas.get
    .omit({ schemaVersion: true, selector: true })
    .extend({
      selector: glossaryCheckoutSelectorSchema.default({ kind: "primary" }),
    })
    .strict(),
  create: glossaryOperationRequestSchemas.create
    .omit({ schemaVersion: true, selector: true })
    .extend({
      selector: glossaryCheckoutSelectorSchema.default({ kind: "primary" }),
    })
    .strict(),
  create_batch: glossaryOperationRequestSchemas.create_batch
    .omit({ schemaVersion: true, selector: true })
    .extend({
      selector: glossaryCheckoutSelectorSchema.default({ kind: "primary" }),
    })
    .strict(),
  update: glossaryOperationRequestSchemas.update
    .omit({ schemaVersion: true, selector: true })
    .extend({
      selector: glossaryCheckoutSelectorSchema.default({ kind: "primary" }),
    })
    .strict(),
  delete: glossaryOperationRequestSchemas.delete
    .omit({ schemaVersion: true, selector: true })
    .extend({
      selector: glossaryCheckoutSelectorSchema.default({ kind: "primary" }),
    })
    .strict(),
  validate: glossaryOperationRequestSchemas.validate
    .omit({ schemaVersion: true, selector: true })
    .extend({
      selector: glossaryCheckoutSelectorSchema.default({ kind: "primary" }),
    })
    .strict(),
} as const;

/** 用語集ランタイム操作と、MCP に公開するツール名・説明の対応表。 */
export const GLOSSARY_MCP_TOOL_DEFINITIONS = [
  {
    name: "glossary.list_targets",
    operation: "list_targets",
    description: "Show authorized checkout selectors.",
  },
  {
    name: "glossary.list",
    operation: "list",
    description: "List canonical entries in YAML order.",
  },
  {
    name: "glossary.search",
    operation: "search",
    description: "Search entries without fuzzy matching.",
  },
  {
    name: "glossary.get",
    operation: "get",
    description: "Resolve a term or alias.",
  },
  {
    name: "glossary.create",
    operation: "create",
    description: "Add one entry in explicit or proactive mode.",
  },
  {
    name: "glossary.create_batch",
    operation: "create_batch",
    description: "Add entries as one all-or-conflict batch.",
  },
  {
    name: "glossary.update",
    operation: "update",
    description: "Replace one entry on explicit user request.",
  },
  {
    name: "glossary.delete",
    operation: "delete",
    description: "Delete one entry on explicit user request.",
  },
  {
    name: "glossary.validate",
    operation: "validate",
    description: "Check the glossary without writing.",
  },
] as const satisfies ReadonlyArray<{
  name: string;
  operation: GlossaryRuntimeOperation;
  description: string;
}>;

/** 公開入力に要求の版を加えて共通ランタイムへ送り、構造化結果と MCP のエラー状態を返す。 */
async function invoke(
  operation: GlossaryRuntimeOperation,
  input: Record<string, unknown>,
  deps: GlossaryMcpRuntimeDeps,
) {
  const value = await callGlossaryRuntime(
    {
      operation,
      path: GLOSSARY_RUNTIME_OPERATION_PATHS[operation],
      body: { schemaVersion: GLOSSARY_RUNTIME_SCHEMA_VERSION, ...input },
    },
    { ...deps, adapter: "mcp" },
  );
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value,
    ...("ok" in value && value.ok === false ? { isError: true } : {}),
  };
}

/** 用語集 MCP を構成し、読み取り専用の場合は作成・更新・削除のツールを登録しない。 */
export function createWithMateGlossaryMcpServer(
  deps: GlossaryMcpRuntimeDeps = {},
  readOnly = false,
  nameSeparator: "." | "_" = ".",
): McpServer {
  const server = new McpServer(
    { name: "withmate-glossary", version: "1.0.0" },
    { instructions: GLOSSARY_MCP_SERVER_INSTRUCTIONS },
  );
  const definitions = new Map(
    GLOSSARY_MCP_TOOL_DEFINITIONS.map((definition) => [
      definition.operation,
      definition,
    ]),
  );
  const prefix = `glossary${nameSeparator}`;

  server.registerTool(
    `${prefix}list_targets`,
    {
      description: definitions.get("list_targets")!.description,
      inputSchema: GLOSSARY_PUBLIC_INPUT_SCHEMAS.list_targets,
    },
    (input) => invoke("list_targets", input, deps),
  );
  server.registerTool(
    `${prefix}list`,
    {
      description: definitions.get("list")!.description,
      inputSchema: GLOSSARY_PUBLIC_INPUT_SCHEMAS.list,
    },
    (input) => invoke("list", input, deps),
  );
  server.registerTool(
    `${prefix}search`,
    {
      description: definitions.get("search")!.description,
      inputSchema: GLOSSARY_PUBLIC_INPUT_SCHEMAS.search,
    },
    (input) => invoke("search", input, deps),
  );
  server.registerTool(
    `${prefix}get`,
    {
      description: definitions.get("get")!.description,
      inputSchema: GLOSSARY_PUBLIC_INPUT_SCHEMAS.get,
    },
    (input) => invoke("get", input, deps),
  );
  if (!readOnly) {
    server.registerTool(
      `${prefix}create`,
      {
        description: definitions.get("create")!.description,
        inputSchema: GLOSSARY_PUBLIC_INPUT_SCHEMAS.create,
      },
      (input) => invoke("create", input, deps),
    );
    server.registerTool(
      `${prefix}create_batch`,
      {
        description: definitions.get("create_batch")!.description,
        inputSchema: GLOSSARY_PUBLIC_INPUT_SCHEMAS.create_batch,
      },
      (input) => invoke("create_batch", input, deps),
    );
    server.registerTool(
      `${prefix}update`,
      {
        description: definitions.get("update")!.description,
        inputSchema: GLOSSARY_PUBLIC_INPUT_SCHEMAS.update,
      },
      (input) => invoke("update", input, deps),
    );
    server.registerTool(
      `${prefix}delete`,
      {
        description: definitions.get("delete")!.description,
        inputSchema: GLOSSARY_PUBLIC_INPUT_SCHEMAS.delete,
      },
      (input) => invoke("delete", input, deps),
    );
  }
  server.registerTool(
    `${prefix}validate`,
    {
      description: definitions.get("validate")!.description,
      inputSchema: GLOSSARY_PUBLIC_INPUT_SCHEMAS.validate,
    },
    (input) => invoke("validate", input, deps),
  );

  return server;
}
