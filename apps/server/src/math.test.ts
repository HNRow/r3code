import { describe, expect, it } from "@effect/vitest";

import { clamp, sum } from "./math.ts";

describe("sum", () => {
  it("adds positive numbers", () => {
    expect(sum(2, 3)).toBe(5);
  });

  it("adds negative numbers", () => {
    expect(sum(-2, -3)).toBe(-5);
  });

  it("adds mixed signs", () => {
    expect(sum(-2, 3)).toBe(1);
  });

  it("returns the other operand when adding zero", () => {
    expect(sum(0, 7)).toBe(7);
  });
});

describe("clamp", () => {
  it("keeps values inside the range", () => {
    expect(clamp(5, 0, 10)).toBe(5);
  });

  it("caps values above the range", () => {
    expect(clamp(12, 0, 10)).toBe(10);
  });

  it("raises values below the range", () => {
    expect(clamp(-3, 0, 10)).toBe(0);
  });

  it("returns the minimum at the lower bound", () => {
    expect(clamp(0, 0, 10)).toBe(0);
  });

  it("returns the maximum at the upper bound", () => {
    expect(clamp(10, 0, 10)).toBe(10);
  });

  it("handles negative ranges", () => {
    expect(clamp(-5, -10, -1)).toBe(-5);
  });

  it("handles a zero-width range", () => {
    expect(clamp(42, 3, 3)).toBe(3);
  });

  it("handles fractional values", () => {
    expect(clamp(2.5, 0, 2)).toBe(2);
  });
});
