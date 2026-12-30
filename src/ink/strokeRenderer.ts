import {
  PAGE_HEIGHT,
  PAGE_WIDTH,
  type InkTool,
  type NotePage,
  type PaperTemplate,
  type Stroke,
  type StrokePoint,
} from '../types';

export const PAPER_BG_COLOR = '#FAF8F4';

export function clampPressure(raw: number, pointerType?: string): number {
  // Mice and non-pressure touch devices often report 0 or 0.5
  if (pointerType === 'mouse' && (raw === 0 || raw === 0.5)) {
    return 0.55;
  }
  if (!Number.isFinite(raw) || raw <= 0) return 0.5;
  return Math.min(1, Math.max(0.05, raw));
}

export function smoothPressure(prev: number, next: number, alpha = 0.35): number {
  return prev + (next - prev) * alpha;
}

export function computeStrokeWidth(baseSize: number, pressure: number, tool: InkTool): number {
  if (tool === 'eraser') {
    return baseSize * 5.2;
  }
  if (tool === 'highlighter') {
    return baseSize * 4.8;
  }
  // Calligraphic dynamic pressure response for stylus pen
  const p = Math.min(1, Math.max(0.05, pressure));
  return Math.max(0.9, baseSize * (0.35 + Math.pow(p, 0.85) * 1.45));
}

export function drawPaperTemplate(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  template: PaperTemplate
): void {
  ctx.save();
  ctx.fillStyle = PAPER_BG_COLOR;
  ctx.fillRect(0, 0, width, height);

  if (template === 'ruled') {
    const lineSpacing = 48;
    const topMargin = 112;
    ctx.strokeStyle = '#DCE3EC';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    for (let y = topMargin; y < height - 32; y += lineSpacing) {
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    ctx.stroke();

    // Soft left margin line
    ctx.strokeStyle = 'rgba(220, 120, 120, 0.42)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(104, 0);
    ctx.lineTo(104, height);
    ctx.stroke();
  } else if (template === 'grid') {
    const step = 40;
    ctx.strokeStyle = '#E2E7EF';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = step; x < width; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
    }
    for (let y = step; y < height; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    ctx.stroke();
  } else if (template === 'dot') {
    const step = 36;
    ctx.fillStyle = '#BFC8D6';
    for (let y = step; y < height; y += step) {
      for (let x = step; x < width; x += step) {
        ctx.fillRect(x - 1.25, y - 1.25, 2.5, 2.5);
      }
    }
  }
  ctx.restore();
}

/**
 * Draws a single incremental quadratic segment between three consecutive points
 * (prev2 -> prev1 -> curr) with smoothly interpolated pressure width.
 */
export function drawSmoothSegment(
  ctx: CanvasRenderingContext2D,
  p0: StrokePoint,
  p1: StrokePoint,
  p2: StrokePoint,
  tool: InkTool,
  color: string,
  baseSize: number
): void {
  const mid1X = (p0.x + p1.x) * 0.5;
  const mid1Y = (p0.y + p1.y) * 0.5;
  const mid2X = (p1.x + p2.x) * 0.5;
  const mid2Y = (p1.y + p2.y) * 0.5;

  const avgPressure = (p0.p + p1.p + p2.p) / 3;
  ctx.lineWidth = computeStrokeWidth(baseSize, avgPressure, tool);
  ctx.lineCap = tool === 'highlighter' ? 'butt' : 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = color;

  ctx.beginPath();
  ctx.moveTo(mid1X, mid1Y);
  ctx.quadraticCurveTo(p1.x, p1.y, mid2X, mid2Y);
  ctx.stroke();
}

/**
 * Renders a complete vector stroke onto a target ink canvas context.
 * For highlighters, renders onto an isolated scratch canvas first so opacity
 * never stacks or muddies along a single stroke.
 */
export function renderCompleteStroke(
  inkCtx: CanvasRenderingContext2D,
  stroke: Stroke,
  scratchCanvas?: HTMLCanvasElement
): void {
  const pts = stroke.points;
  if (pts.length === 0) return;

  if (stroke.tool === 'highlighter' && scratchCanvas) {
    const sCtx = scratchCanvas.getContext('2d');
    if (sCtx) {
      sCtx.clearRect(0, 0, scratchCanvas.width, scratchCanvas.height);
      sCtx.save();
      sCtx.globalCompositeOperation = 'source-over';
      sCtx.globalAlpha = 1;
      renderStrokePath(sCtx, stroke);
      sCtx.restore();

      inkCtx.save();
      inkCtx.globalCompositeOperation = 'multiply';
      inkCtx.globalAlpha = 0.32;
      inkCtx.drawImage(scratchCanvas, 0, 0);
      inkCtx.restore();
      return;
    }
  }

  inkCtx.save();
  if (stroke.tool === 'eraser') {
    inkCtx.globalCompositeOperation = 'destination-out';
    inkCtx.globalAlpha = 1;
  } else if (stroke.tool === 'highlighter') {
    inkCtx.globalCompositeOperation = 'multiply';
    inkCtx.globalAlpha = 0.32;
  } else {
    inkCtx.globalCompositeOperation = 'source-over';
    inkCtx.globalAlpha = 1;
  }
  renderStrokePath(inkCtx, stroke);
  inkCtx.restore();
}

export function renderStrokePath(ctx: CanvasRenderingContext2D, stroke: Stroke): void {
  const pts = stroke.points;
  if (pts.length === 0) return;

  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineCap = stroke.tool === 'highlighter' ? 'round' : 'round';
  ctx.lineJoin = 'round';

  if (pts.length === 1) {
    const r = computeStrokeWidth(stroke.size, pts[0].p, stroke.tool) * 0.5;
    ctx.beginPath();
    ctx.arc(pts[0].x, pts[0].y, r, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  if (stroke.tool === 'highlighter' || stroke.tool === 'eraser') {
    // Uniform-width smooth quadratic path
    ctx.lineWidth = computeStrokeWidth(stroke.size, 0.5, stroke.tool);
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length - 1; i++) {
      const midX = (pts[i].x + pts[i + 1].x) * 0.5;
      const midY = (pts[i].y + pts[i + 1].y) * 0.5;
      ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
    return;
  }

  // Variable-width pressure-sensitive pen rendering
  // First half-segment
  const firstMidX = (pts[0].x + pts[1].x) * 0.5;
  const firstMidY = (pts[0].y + pts[1].y) * 0.5;
  ctx.lineWidth = computeStrokeWidth(stroke.size, (pts[0].p + pts[1].p) * 0.5, 'pen');
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  ctx.lineTo(firstMidX, firstMidY);
  ctx.stroke();

  for (let i = 1; i < pts.length - 1; i++) {
    drawSmoothSegment(ctx, pts[i - 1], pts[i], pts[i + 1], 'pen', stroke.color, stroke.size);
  }

  // Final tail segment
  const n = pts.length;
  const lastMidX = (pts[n - 2].x + pts[n - 1].x) * 0.5;
  const lastMidY = (pts[n - 2].y + pts[n - 1].y) * 0.5;
  ctx.lineWidth = computeStrokeWidth(stroke.size, (pts[n - 2].p + pts[n - 1].p) * 0.5, 'pen');
  ctx.beginPath();
  ctx.moveTo(lastMidX, lastMidY);
  ctx.lineTo(pts[n - 1].x, pts[n - 1].y);
  ctx.stroke();
}

export function renderFullPageToOffscreen(
  page: NotePage,
  template: PaperTemplate,
  legacyImg?: HTMLImageElement | null,
  scale = 1
): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = Math.round(PAGE_WIDTH * scale);
  out.height = Math.round(PAGE_HEIGHT * scale);
  const ctx = out.getContext('2d')!;
  ctx.scale(scale, scale);

  drawPaperTemplate(ctx, PAGE_WIDTH, PAGE_HEIGHT, template);

  const inkCanvas = document.createElement('canvas');
  inkCanvas.width = PAGE_WIDTH;
  inkCanvas.height = PAGE_HEIGHT;
  const inkCtx = inkCanvas.getContext('2d')!;

  if (legacyImg) {
    inkCtx.drawImage(legacyImg, 0, 0, PAGE_WIDTH, PAGE_HEIGHT);
  }

  const scratch = document.createElement('canvas');
  scratch.width = PAGE_WIDTH;
  scratch.height = PAGE_HEIGHT;

  for (const stroke of page.strokes) {
    renderCompleteStroke(inkCtx, stroke, scratch);
  }

  ctx.drawImage(inkCanvas, 0, 0, PAGE_WIDTH, PAGE_HEIGHT);
  return out;
}
