// Local diagnostic snapshot. Codex loads the provider's ModelInfo directly
// from model_catalog_url. Never turn this snapshot into a second model source.
import { table, type Table } from "./table.ts";

export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type Effort = (typeof EFFORTS)[number];

const EFFORT_DESCRIPTIONS: Record<Effort, string> = {
  none: "Без рассуждений",
  minimal: "Минимум рассуждений для быстрого ответа",
  low: "Быстрые ответы на простые вопросы",
  medium: "Баланс скорости и глубины для повседневных задач",
  high: "Глубокий анализ сложных задач",
  xhigh: "Более подробный разбор сложных задач",
  max: "Максимальная глубина анализа",
  ultra: "Максимальная глубина анализа с автоматическим делегированием",
};

export interface ReasoningLevel {
  effort: Effort;
  description: string;
}

export interface CodexModel {
  slug: string;
  display_name: string;
  description: string;
  default_reasoning_level: Effort | null;
  supported_reasoning_levels: ReasoningLevel[];
  priority: number;
  context_window?: number;
  max_output_tokens?: number;
  input_modalities: ("text" | "image")[];
}

export interface CodexCatalog {
  models: CodexModel[];
}

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

function verifiedLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error("Invalid model limit");
  return value;
}

function readReasoning(raw: Table) {
  const block = table(raw.capabilities).reasoning;
  const policy = table(block);
  const items = policy.effort ?? [];
  if (!Array.isArray(items) || new Set(items).size !== items.length ||
      items.some(x => !EFFORTS.includes(x)) ||
      (block !== undefined && policy.supported !== (items.length > 0))) {
    throw new Error("Invalid model reasoning policy");
  }
  const efforts = items as Effort[];
  const choice = policy.default_effort;
  if (choice != null && !efforts.includes(choice as Effort)) throw new Error("Invalid default effort");
  return {
    default_reasoning_level: (choice ?? null) as Effort | null,
    supported_reasoning_levels: efforts.map(effort => ({effort, description: EFFORT_DESCRIPTIONS[effort]})),
  };
}

function inputModalities(raw: Table): ("text" | "image")[] {
  const fromArray = (value: unknown): ("text" | "image")[] => {
    if (!Array.isArray(value)) return [];
    const out: ("text" | "image")[] = [];
    for (const item of value) {
      const name = (typeof item === "string" ? item : asString(table(item).type))?.toLowerCase() ?? "";
      if (name === "image" || name.startsWith("image/")) {
        if (!out.includes("image")) out.push("image");
      } else if (name === "text") {
        if (!out.includes("text")) out.push("text");
      }
    }
    return out;
  };
  const direct = fromArray(raw.input_modalities);
  if (direct.length > 0) return direct;
  const modalities = fromArray(table(raw.modalities).input);
  if (modalities.length > 0) return modalities;
  return [];
}

export function toCodexModel(raw: Table, priority: number): CodexModel | null {
  const slug = asString(raw.id) ?? asString(raw.slug);
  if (!slug) return null;
  const displayName = asString(raw.display_name) ?? asString(raw.name) ?? slug;
  const label = displayName.replace(/^Tokenplan(?:\s*·\s*|\s+)/i, "") || slug;
  const limit = table(raw.limit);
  const context = verifiedLimit(limit.context);
  const output = verifiedLimit(limit.output);
  if (context && output && output > context) throw new Error("Model output exceeds context");
  return {
    slug,
    display_name: `Tokenplan · ${label}`,
    description: asString(raw.description) ?? "Модель Tokenplan для нового чата",
    ...readReasoning(raw),
    priority,
    ...(context ? {context_window: context} : {}),
    ...(output ? {max_output_tokens: output} : {}),
    input_modalities: inputModalities(raw),
  };
}

// Accepts the OpenAI-style {data:[...]} list, a bare array, or {models:[...]}.
function modelEntries(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  const root = table(payload);
  return Array.isArray(root.data) ? root.data : Array.isArray(root.models) ? root.models : null;
}

export function modelList(payload: unknown): Table[] {
  return (modelEntries(payload) ?? []).map(table).filter((m) => Object.keys(m).length > 0);
}

export class EmptyCatalogError extends Error {
  constructor(payload: unknown) {
    const list = modelEntries(payload);
    const reason = !list ? 'ответ не содержит списка моделей'
      : list.length === 0 ? 'список моделей пуст'
      : `записей: ${list.length}, нет пригодных идентификаторов`;
    super(`Tokenplan /models: ${reason}.`);
  }
}

export function toCodexCatalog(payload: unknown): CodexCatalog {
  const models: CodexModel[] = [];
  for (const raw of modelList(payload)) {
    const model = toCodexModel(raw, models.length + 1);
    if (model) {
      if (models.some(other => other.slug === model.slug)) throw new Error("Duplicate model ID");
      models.push(model);
    }
  }
  return { models };
}
