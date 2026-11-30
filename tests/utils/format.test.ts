import { describe, expect, it } from "vitest";
import { formatAmount } from "../../src/utils/format.js";

describe("formatAmount (human-readable)", () => {
  it("divides by decimals and trims trailing zeros", () => {
    expect(formatAmount("1500000000", 9)).toBe("1.5");
    expect(formatAmount("1234567890", 6)).toBe("1234.56789");
  });

  it("keeps integer amounts clean", () => {
    expect(formatAmount("2000000000", 9)).toBe("2");
  });

  it("passes through the n/a fallback", () => {
    expect(formatAmount("n/a", 9)).toBe("n/a");
  });

  it("handles small amounts without scientific notation", () => {
    expect(formatAmount("1", 9)).toBe("0.000000001");
  });
});
