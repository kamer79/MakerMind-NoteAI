import { describe, expect, it } from 'vitest';
import {
  clampPressure,
  computeStrokeWidth,
  smoothPressure,
} from '../src/ink/strokeRenderer';

describe('Stylus ink math & pressure response', () => {
  it('clamps stylus pressure safely and normalizes mouse input', () => {
    expect(clampPressure(0, 'mouse')).toBe(0.55);
    expect(clampPressure(0.5, 'mouse')).toBe(0.55);
    expect(clampPressure(0.01, 'pen')).toBe(0.05);
    expect(clampPressure(1.4, 'pen')).toBe(1);
    expect(clampPressure(0.72, 'pen')).toBe(0.72);
  });

  it('smooths pressure transitions with exponential moving average', () => {
    const smoothed = smoothPressure(0.2, 1.0, 0.35);
    expect(smoothed).toBeCloseTo(0.48, 2);
    expect(smoothed).toBeGreaterThan(0.2);
    expect(smoothed).toBeLessThan(1.0);
  });

  it('varies pen width dynamically with pressure while keeping highlighter/eraser consistent', () => {
    const lightPen = computeStrokeWidth(4, 0.1, 'pen');
    const heavyPen = computeStrokeWidth(4, 0.95, 'pen');
    expect(heavyPen).toBeGreaterThan(lightPen * 2.5);

    const hlLight = computeStrokeWidth(4, 0.1, 'highlighter');
    const hlHeavy = computeStrokeWidth(4, 0.95, 'highlighter');
    expect(hlLight).toBe(hlHeavy);

    const er = computeStrokeWidth(4, 0.5, 'eraser');
    expect(er).toBeGreaterThan(heavyPen * 2);
  });
});
