import { describe, expect, test } from "bun:test";
import { formatByteBound } from "../src/web/format.ts";

describe("byte bounds", () => {
    test("round in the safe direction at the displayed precision", () => {
        const gib = 1024 ** 3;
        // 10.4 GiB: an upper bound must not read as 10 GiB.
        expect(formatByteBound(10.4 * gib, "up")).toBe("11 GiB");
        expect(formatByteBound(10.4 * gib, "down")).toBe("10 GiB");
        // 10.6 GiB: a lower bound must not read as 11 GiB.
        expect(formatByteBound(10.6 * gib, "down")).toBe("10 GiB");
        // Below ten units, one decimal place, rounded the same way.
        expect(formatByteBound(4.21 * gib, "up")).toBe("4.3 GiB");
        expect(formatByteBound(4.29 * gib, "down")).toBe("4.2 GiB");
        expect(formatByteBound(512.4, "up")).toBe("513 B");
    });
});
