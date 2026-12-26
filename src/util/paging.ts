import { z } from "zod";
import { HttpError } from "../live/service.js";

/** Admin lists are paged on the server: `?page=1&limit=10&q=…`. `search` is accepted as an older name for `q`. */
export const DEFAULT_PAGE_SIZE = 10;
export const MAX_PAGE_SIZE = 100;

export const pageQuery = z
  .object({
    page: z.coerce.number().int().min(1).max(100_000).default(1),
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    q: z.string().trim().max(200).optional(),
    search: z.string().trim().max(200).optional(),
  })
  .transform(({ search, q, ...rest }) => ({ ...rest, q: (q || search || "").trim() }));

export type PageQuery = z.output<typeof pageQuery>;

/** Parses `pageQuery` merged with extra filters; throws a 400-ready message on bad input. */
export function parsePage<S extends z.ZodRawShape>(
  query: unknown,
  extra?: S,
): PageQuery & z.output<z.ZodObject<S>> {
  const base = pageQuery.safeParse(query);
  if (!base.success) throw new HttpError(400, "Invalid page, limit or search");
  if (!extra) return base.data as PageQuery & z.output<z.ZodObject<S>>;
  const more = z.object(extra).safeParse(query);
  if (!more.success) {
    const first = Object.entries(more.error.flatten().fieldErrors)[0];
    throw new HttpError(400, first ? `Invalid ${first[0]}` : "Invalid filter");
  }
  return { ...base.data, ...more.data } as PageQuery & z.output<z.ZodObject<S>>;
}

export const skipOf = (p: { page: number; limit: number }) => (p.page - 1) * p.limit;

export function paged<T>(items: T[], total: number, p: { page: number; limit: number }) {
  return { items, total, page: p.page, limit: p.limit };
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Case-insensitive "contains" match, or null when the search is empty. */
export function containsRx(q: string): RegExp | null {
  return q ? new RegExp(escapeRegex(q), "i") : null;
}

/** Digits of a phone search, so "98765 43210" and "+91 98765…" both match stored numbers. */
export function phoneDigits(q: string): string {
  const d = q.replace(/\D/g, "");
  return d.length >= 3 ? d : "";
}

/** "1" / "true" / "0" / "false" query flags. */
export const boolFlag = z
  .enum(["1", "0", "true", "false"])
  .transform((v) => v === "1" || v === "true")
  .optional();
