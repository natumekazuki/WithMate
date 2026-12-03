import { regexes } from "zod";
import type {
  LiveElicitationField,
  LiveElicitationRequest,
} from "./runtime-state.js";

const mcpDateTimePattern = regexes.datetime({ offset: true });

/** エディターの下書きではなく送信された値を検証する。省略は任意項目だけに許可する。 */
export function isValidCodexElicitationField(
  field: LiveElicitationField,
  value: unknown,
): boolean {
  if (value === undefined) return !field.required;
  switch (field.type) {
    case "text": {
      if (typeof value !== "string" || (field.required && !value.trim()))
        return false;
      const length = [...value].length;
      if (
        (field.minLength !== undefined && length < field.minLength) ||
        (field.maxLength !== undefined && length > field.maxLength)
      )
        return false;
      if (field.format === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))
        return false;
      if (field.format === "uri" && !URL.canParse(value)) return false;
      if (field.format === "date" && !regexes.date.test(value)) return false;
      if (
        field.format === "date-time" &&
        !mcpDateTimePattern.test(value.toUpperCase())
      )
        return false;
      return true;
    }
    case "select":
      return (
        typeof value === "string" &&
        Boolean(value.trim()) &&
        (field.allowFreeText === true ||
          field.options.some((option) => option.value === value))
      );
    case "multi-select":
      return (
        Array.isArray(value) &&
        new Set(value).size === value.length &&
        (!field.required || value.length > 0) &&
        (field.minItems === undefined || value.length >= field.minItems) &&
        (field.maxItems === undefined || value.length <= field.maxItems) &&
        value.every(
          (item) =>
            typeof item === "string" &&
            Boolean(item.trim()) &&
            (field.allowFreeText === true ||
              field.options.some((option) => option.value === item)),
        )
      );
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        (field.numberKind !== "integer" || Number.isInteger(value)) &&
        (field.minimum === undefined || value >= field.minimum) &&
        (field.maximum === undefined || value <= field.maximum)
      );
  }
}

/** Codex フォームの回答を受け付ける境界で、回答全体を検証する。 */
export function isValidCodexElicitationContent(
  fields: LiveElicitationField[],
  content: unknown,
): boolean {
  const values = content === undefined ? {} : content;
  if (values === null || typeof values !== "object" || Array.isArray(values))
    return false;
  const record = values as Record<string, unknown>;
  return (
    Object.keys(record).every((name) =>
      fields.some((field) => field.name === name),
    ) &&
    fields.every((field) =>
      isValidCodexElicitationField(
        field,
        Object.hasOwn(record, field.name) ? record[field.name] : undefined,
      ),
    )
  );
}

/** 共通フォームの送信済みの値を検証する。Codex MCP の厳密な書式と他のフォームの入力制約を保つ。 */
export function isValidLiveElicitationContent(
  request: LiveElicitationRequest,
  content: unknown,
): boolean {
  if (request.provider === "codex")
    return isValidCodexElicitationContent(request.fields, content);

  const values = content === undefined ? {} : content;
  if (values === null || typeof values !== "object" || Array.isArray(values))
    return false;
  const record = values as Record<string, unknown>;
  if (
    Object.keys(record).some(
      (name) => !request.fields.some((field) => field.name === name),
    )
  )
    return false;

  return request.fields.every((field) => {
    const value = Object.hasOwn(record, field.name)
      ? record[field.name]
      : undefined;
    // 任意の空欄は GUI が応答から省くが、選択数の下限があれば選択は必要。
    if (value === undefined)
      return (
        !field.required && (field.type !== "multi-select" || !field.minItems)
      );
    // 通常フォームの文字数判定と選択値の書式は既存 GUI に合わせる。
    if (field.type === "text" || field.type === "select") {
      if (typeof value !== "string" || !value.trim()) return false;
      if (
        field.type === "select" &&
        !field.allowFreeText &&
        !field.options.some((option) => option.value === value)
      )
        return false;
      const checked = field.type === "text" ? value.trim() : value;
      return (
        (field.minLength === undefined || checked.length >= field.minLength) &&
        (field.maxLength === undefined || checked.length <= field.maxLength) &&
        (field.format !== "email" ||
          /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(checked)) &&
        (field.format !== "uri" || URL.canParse(checked)) &&
        (field.format !== "date" || regexes.date.test(checked)) &&
        (field.format !== "date-time" ||
          !Number.isNaN(new Date(checked).getTime()))
      );
    }
    // 選択肢・型・数値範囲は Provider が違っても同じ制約で扱う。
    return isValidCodexElicitationField(field, value);
  });
}
