import { describe, it, expect } from "vitest";
import { normalizeDeg, rotateCss, snapDeg } from "./rotate";

describe("object rotation", () => {
  it("round-trips a point 90° around origin", () => {
    const p = rotateCss({ x: 10, y: 0 }, { x: 0, y: 0 }, 90);
    expect(p.x).toBeCloseTo(0, 6);
    expect(p.y).toBeCloseTo(10, 6);
    const back = rotateCss(p, { x: 0, y: 0 }, -90);
    expect(back.x).toBeCloseTo(10, 6);
    expect(back.y).toBeCloseTo(0, 6);
  });

  it("normalizes and snaps angles", () => {
    expect(normalizeDeg(190)).toBe(-170);
    expect(snapDeg(22)).toBe(15);
    expect(snapDeg(23)).toBe(30);
    expect(snapDeg(-180)).toBe(180);
  });

  it("keeps angles within (-180, 180] and avoids -0 after rounding", () => {
    expect(normalizeDeg(180)).toBe(180);
    expect(normalizeDeg(-180)).toBe(180);
    expect(normalizeDeg(540)).toBe(180);
    expect(normalizeDeg(-540)).toBe(180);
    expect(normalizeDeg(-179.96)).toBe(180);
    expect(normalizeDeg(-179.94)).toBe(-179.9);
    expect(normalizeDeg(179.96)).toBe(180);
    expect(Object.is(normalizeDeg(-0.04), 0)).toBe(true);
  });
});
