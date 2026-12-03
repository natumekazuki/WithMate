import { regexes } from "zod";
import type {
  LiveElicitationField,
  LiveElicitationRequest,
} from "./runtime-state.js";

const mcpDateTimePattern = regexes.datetime({ offset: true });
const formDateTimePattern = regexes.datetime({ offset: true, local: true });

/** 送信に含まれる値だけを検証する。任意欄の省略には、その値の型や範囲の制約を適用しない。 */
function validateField(
  field: LiveElicitationField,
  value: unknown,
  codex: boolean,
  codexForm: boolean,
): string | null {
  const { title } = field;
  const invalid = `Enter a valid answer for ${title}.`;
  if (value === undefined) {
    if (!field.required) return null;
    if (!codexForm) {
      if (field.type === "multi-select") return `Select at least 1 ${title}.`;
      if (field.type === "select")
        return field.allowFreeText ? `Enter ${title}.` : `Select ${title}.`;
    }
    return `${title} is required.`;
  }

  switch (field.type) {
    case "text":
    case "select": {
      if (typeof value !== "string") return invalid;
      if (!value.trim() && (field.required || field.type === "select"))
        return field.type === "text"
          ? `${title} is required.`
          : field.allowFreeText
            ? `Enter ${title}.`
            : `Select ${title}.`;
      if (
        field.type === "select" &&
        !field.allowFreeText &&
        !field.options.some((option) => option.value === value)
      )
        return invalid;

      // 書式チェックで空白を除く場合も、長さは Provider に届く原文に対して検証する。
      const checked = !codex && field.type === "text" ? value.trim() : value;
      const length = [...value].length;
      if (field.minLength !== undefined && length < field.minLength)
        return `${title} must be at least ${field.minLength} characters.`;
      if (field.maxLength !== undefined && length > field.maxLength)
        return `${title} must be at most ${field.maxLength} characters.`;
      if (
        field.format === "email" &&
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(checked)
      )
        return `Enter a valid email address for ${title}.`;
      if (field.format === "uri" && !URL.canParse(checked))
        return `Enter a valid URI for ${title}.`;
      if (field.format === "date" && !regexes.date.test(checked))
        return codexForm
          ? `Enter a valid date (YYYY-MM-DD) for ${title}.`
          : `Enter a valid date for ${title}.`;
      if (
        field.format === "date-time" &&
        !(codex ? mcpDateTimePattern : formDateTimePattern).test(
          checked.toUpperCase(),
        )
      )
        return codexForm
          ? `Enter ${title} as an ISO date and time with a time zone (Z or +09:00).`
          : `Enter a valid date and time for ${title}.`;
      return null;
    }
    case "multi-select": {
      if (!Array.isArray(value)) return invalid;
      if (value.length === 0 && (field.required || (field.minItems ?? 0) > 0))
        return `Select at least 1 ${title}.`;
      if (field.minItems !== undefined && value.length < field.minItems)
        return `${title} must have at least ${field.minItems} items.`;
      if (field.maxItems !== undefined && value.length > field.maxItems)
        return `${title} must have at most ${field.maxItems} items.`;
      if (
        new Set(value).size !== value.length ||
        !value.every(
          (item) =>
            typeof item === "string" &&
            (field.options.some((option) => option.value === item) ||
              (field.allowFreeText && Boolean(item.trim()))),
        )
      )
        return invalid;
      return null;
    }
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value))
        return `Enter a number for ${title}.`;
      if (field.numberKind === "integer" && !Number.isInteger(value))
        return `Enter an integer for ${title}.`;
      if (field.minimum !== undefined && value < field.minimum)
        return `${title} must be at least ${field.minimum}.`;
      if (field.maximum !== undefined && value > field.maximum)
        return `${title} must be at most ${field.maximum}.`;
      return null;
    case "boolean":
      return typeof value === "boolean" ? null : invalid;
  }
}

/** 送信値に未知の欄を許さず、元の欄順で最初の違反を返す。 */
function validateContent(
  fields: readonly LiveElicitationField[],
  content: unknown,
  codex: boolean,
  codexForm = codex,
): string | null {
  const values = content === undefined ? {} : content;
  if (values === null || typeof values !== "object" || Array.isArray(values))
    return "Invalid input response.";
  const record = values as Record<string, unknown>;
  if (
    Object.keys(record).some(
      (name) => !fields.some((field) => field.name === name),
    )
  )
    return "Invalid input response.";
  for (const field of fields) {
    const error = validateField(
      field,
      Object.hasOwn(record, field.name) ? record[field.name] : undefined,
      codex,
      codexForm,
    );
    if (error) return error;
  }
  return null;
}

/** Codex へ元の RPC を返す直前に、Provider 側のフォーム定義に対しても回答を照合する。 */
export function isValidCodexElicitationContent(
  fields: LiveElicitationField[],
  content: unknown,
): boolean {
  return validateContent(fields, content, true) === null;
}

/** GUI と Agent の入口の違いで、同じ回答の可否が変わらないようにする。 */
export function validateLiveElicitationContent(
  request: LiveElicitationRequest,
  content: unknown,
): string | null {
  const codex = request.provider === "codex";
  return validateContent(
    request.fields,
    content,
    codex,
    codex && request.kind !== "question",
  );
}
