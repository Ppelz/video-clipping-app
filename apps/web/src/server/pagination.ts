import { z } from "zod";

/** Cursor pagination: stable while rows are added, and cheap on large tables. */
export const pageSchema = z.object({
  cursor: z.uuid().optional(),
  limit: z.int().min(1).max(100).default(20),
});

export type PageInput = z.input<typeof pageSchema>;

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** Prisma arguments for one page. Order by a unique combination ending in `id`. */
export function pageArgs(input: PageInput = {}) {
  const { cursor, limit } = pageSchema.parse(input);
  return {
    limit,
    args: { take: limit + 1, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) },
  };
}

/** `rows` holds one more than `limit` when another page exists. */
export function toPage<T extends { id: string }>(rows: T[], limit: number): Page<T> {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
}
