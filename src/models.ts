// Mapping from the gateway GET /v1/models payload to the shape Codex parses
// from model_catalog_json (ModelInfo), adapted from the fork base's mapping.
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

// Owner DTO defaults: reasoning on unless explicitly unsupported, these efforts.
export const DEFAULT_EFFORTS: Effort[] = ["minimal", "low", "medium", "high", "xhigh", "max"];
export const FALLBACK_CONTEXT = 1_048_576;
export const FALLBACK_OUTPUT = 384_000;

export interface ReasoningLevel {
  effort: Effort;
  description: string;
}

// The shape Codex parses from model_catalog_json (codex-rs ModelInfo).
export interface CodexModel {
  slug: string;
  display_name: string;
  description: string;
  default_reasoning_level: Effort | null;
  supported_reasoning_levels: ReasoningLevel[];
  shell_type: "unified_exec";
  visibility: "list";
  supported_in_api: true;
  priority: number;
  support_verbosity: false;
  default_verbosity: null;
  default_reasoning_summary: "none";
  apply_patch_tool_type: "freeform";
  web_search_tool_type: "text";
  truncation_policy: { mode: "tokens"; limit: number };
  experimental_supported_tools: string[];
  context_window: number;
  input_modalities: ("text" | "image")[];
  base_instructions: string;
}

export interface CodexCatalog {
  models: CodexModel[];
}

// Codex needs a system prompt per model; a short generic one is enough here.
export const BASE_INSTRUCTIONS =
  "You are a coding agent running in the Codex CLI, a terminal-based coding assistant. " +
  "Be precise, safe, and helpful. Receive user prompts and context from the harness, " +
  "communicate with the user by streaming thinking and responses, and emit function calls " +
  "to run terminal commands and apply patches. Follow the repository instructions in " +
  "AGENTS.md files where present, prefer reading code before changing it, and keep changes " +
  "scoped to the task. Validate your work when the project provides tests or a build.";

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

export interface ModelLimits {
  context: number;
  output: number;
}

// Context/output fallbacks from the owner DTO (1M context, 384k output).
export function modelLimits(raw: Table): ModelLimits {
  const limit = table(raw.limit);
  const limits = table(raw.limits);
  const context =
    asNumber(raw.context_window) ??
    asNumber(raw.context_length) ??
    asNumber(raw.max_context_length) ??
    asNumber(raw.max_model_len) ??
    asNumber(raw.contextWindow) ??
    asNumber(raw.max_context_tokens) ??
    asNumber(limit.context) ??
    asNumber(limits.context) ??
    FALLBACK_CONTEXT;
  const output =
    asNumber(raw.max_output_tokens) ??
    asNumber(raw.max_completion_tokens) ??
    asNumber(raw.output_limit) ??
    asNumber(raw.max_tokens) ??
    asNumber(limit.output) ??
    asNumber(limits.output) ??
    FALLBACK_OUTPUT;
  return { context, output };
}

// Reasoning defaults to true unless the payload says it is unsupported.
export function reasoningSupported(raw: Table): boolean {
  const caps = table(raw.capabilities);
  const capsReasoning = caps.reasoning;
  if (capsReasoning === false) return false;
  if (typeof capsReasoning === "object" && capsReasoning !== null) {
    if ((capsReasoning as Table).supported === false) return false;
    if ((capsReasoning as Table).supported === true) return true;
  }
  const reasoning = raw.reasoning;
  if (reasoning === false) return false;
  if (typeof reasoning === "object" && reasoning !== null && (reasoning as Table).supported === false) return false;
  if (raw.supports_reasoning === false) return false;
  if (raw.supports_reasoning === true) return true;
  return true;
}

function effortList(value: unknown): Effort[] {
  if (!Array.isArray(value)) return [];
  const found = new Set<string>();
  for (const item of value) {
    const name = typeof item === "string" ? item : asString(table(item).effort);
    if (name) found.add(name.toLowerCase());
  }
  return EFFORTS.filter((effort) => found.has(effort));
}

function explicitEfforts(raw: Table): Effort[] {
  const capsReasoning = table(table(raw.capabilities).reasoning);
  const reasoning = table(raw.reasoning);
  const effortObj = table(raw.effort);
  const candidates: unknown[] = [
    capsReasoning.efforts,
    capsReasoning.effort,
    capsReasoning.supported_efforts,
    capsReasoning.supported_levels,
    capsReasoning.levels,
    reasoning.efforts,
    reasoning.supported_efforts,
    reasoning.supported_levels,
    reasoning.levels,
    effortObj.supported_levels,
    effortObj.efforts,
    raw.reasoning_effort,
    raw.supported_reasoning_levels,
    raw.efforts,
  ];
  for (const candidate of candidates) {
    const levels = effortList(candidate);
    if (levels.length > 0) return levels;
  }
  return [];
}

export function reasoningLevels(raw: Table): ReasoningLevel[] {
  if (!reasoningSupported(raw)) return [];
  const efforts = explicitEfforts(raw);
  const chosen = efforts.length > 0 ? efforts : DEFAULT_EFFORTS;
  return chosen.map((effort) => ({ effort, description: EFFORT_DESCRIPTIONS[effort] }));
}

export function defaultReasoningLevel(levels: ReasoningLevel[]): Effort | null {
  const efforts = levels.map((level) => level.effort);
  if (efforts.includes("medium")) return "medium";
  return efforts.find((effort) => effort !== "none") ?? null;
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
  return ["text"];
}

export function toCodexModel(raw: Table, priority: number): CodexModel | null {
  const slug = asString(raw.id) ?? asString(raw.slug);
  if (!slug) return null;
  const displayName = asString(raw.display_name) ?? asString(raw.name) ?? slug;
  const label = displayName.replace(/^Tokenplan(?:\s*·\s*|\s+)/i, "") || slug;
  const levels = reasoningLevels(raw);
  return {
    slug,
    display_name: `Tokenplan · ${label}`,
    description: asString(raw.description) ?? "Модель Tokenplan для нового чата",
    default_reasoning_level: defaultReasoningLevel(levels),
    supported_reasoning_levels: levels,
    shell_type: "unified_exec",
    visibility: "list",
    supported_in_api: true,
    priority,
    support_verbosity: false,
    default_verbosity: null,
    default_reasoning_summary: "none",
    apply_patch_tool_type: "freeform",
    web_search_tool_type: "text",
    truncation_policy: { mode: "tokens", limit: 10_000 },
    experimental_supported_tools: [],
    context_window: modelLimits(raw).context,
    input_modalities: inputModalities(raw),
    base_instructions: BASE_INSTRUCTIONS,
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
    if (model) models.push(model);
  }
  return { models };
}
