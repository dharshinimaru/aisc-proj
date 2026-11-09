/** Minimal Postgres seam. Structurally compatible with Track B's `Queryable` (src/core/store/db.ts). */
export type Row = Record<string, unknown>;
export interface PipelineDb {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}

export const asDate = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));
/** jsonb columns arrive parsed from PGlite and Neon; tolerate a driver that hands back object/array text. */
export const asObj = <T>(v: unknown): T =>
  typeof v === "string" && /^\s*[[{]/.test(v) ? (JSON.parse(v) as T) : (v as T);
