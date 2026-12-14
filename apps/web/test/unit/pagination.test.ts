import { describe, expect, it } from "vitest";
import { pageArgs, toPage } from "@/server/pagination";

const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
const cursor = "6f1f6a2e-0d3a-4c0e-9f57-3c1f4f0f6a11";

describe("pagination", () => {
  it("asks for one extra row and skips the cursor row", () => {
    expect(pageArgs()).toEqual({ limit: 20, args: { take: 21 } });
    expect(pageArgs({ limit: 2, cursor })).toEqual({
      limit: 2,
      args: { take: 3, cursor: { id: cursor }, skip: 1 },
    });
  });

  it("returns a cursor only when more rows exist", () => {
    expect(toPage(rows, 2)).toEqual({ items: [{ id: "a" }, { id: "b" }], nextCursor: "b" });
    expect(toPage(rows, 3)).toEqual({ items: rows, nextCursor: null });
  });

  it.each([{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { cursor: "nope" }])(
    "rejects %o",
    (input) => expect(() => pageArgs(input)).toThrow(),
  );
});
