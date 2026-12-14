export type Table = Record<string, unknown>;

// Общая защита от не-объектов на границах JSON/TOML: массивы и null дают пустую таблицу.
export const table = (value: unknown): Table =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Table) : {};
