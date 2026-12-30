import {
  PAGE_HEIGHT,
  PAGE_WIDTH,
  createId,
  type InkTool,
  type NotePage,
  type PaperTemplate,
  type Stroke,
  type StrokePoint,
} from '../types';
import {
  clampPressure,
  computeStrokeWidth,
  drawPaperTemplate,
  drawSmoothSegment,
  renderCompleteStroke,
  renderFullPageToOffscreen,
  renderStrokePath,
  smoothPressure,
} from './strokeRenderer';

export interface InkEngineCallbacks {
  onStrokesChange: (strokes: Stroke[]) => void;
  onHistoryChange: (canUndo: boolean, canRedo: boolean) => void;
  onZoomChange: (zoomPercent: number) => void;
  getRecordingOffsetMs?: () => number | undefined;
}

const MIN_ZOOM = 0.45;
const MAX_ZOOM = 3.2;
const PALM_CONTACT_THRESHOLD_PX = 24;

export class InkEngine {
  private readonly container: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly callbacks: InkEngineCallbacks;

  // Offscreen buffers in logical page space (1200 x 1600)
  private readonly inkBuffer: HTMLCanvasElement;
  private readonly inkCtx: CanvasRenderingContext2D;
  private readonly scratchBuffer: HTMLCanvasElement;
  private readonly scratchCtx: CanvasRenderingContext2D;

  private page: NotePage = { id: 'init', strokes: [] };
  private legacyImg: HTMLImageElement | null = null;
  private template: PaperTemplate = 'ruled';

  // Tool state
  private tool: InkTool = 'pen';
  private color = '#1A1F2E';
  private size = 4;
  private stylusOnlyMode = false;

  // Undo / redo stacks (snapshots of strokes array)
  private undoStack: Stroke[][] = [];
  private redoStack: Stroke[][] = [];

  // Viewport transform (CSS pixels)
  private viewWidth = 800;
  private viewHeight = 600;
  private fitScale = 1;
  private zoom = 1;
  private panX = 0;
  private panY = 0;

  // Active interaction state
  private activeStroke: Stroke | null = null;
  private activeStrokePointerId: number | null = null;
  private activeStrokeStartedAt = 0;
  private lastPressure = 0.5;
  private activeTouches = new Map<number, { x: number; y: number }>();
  private isPinching = false;
  private pinchStartDist = 0;
  private pinchStartZoom = 1;
  private pinchStartMid = { x: 0, y: 0 };
  private pinchStartPan = { x: 0, y: 0 };
  private isSingleTouchPanning = false;
  private panPointerId: number | null = null;
  private panLast = { x: 0, y: 0 };

  private rafId: number | null = null;
  private resizeObserver: ResizeObserver;

  constructor(
    container: HTMLElement,
    canvas: HTMLCanvasElement,
    callbacks: InkEngineCallbacks
  ) {
    this.container = container;
    this.canvas = canvas;
    const ctx = canvas.getContext('2d', { desynchronized: true });
    if (!ctx) throw new Error('Could not initialize 2D canvas context');
    this.ctx = ctx;
    this.callbacks = callbacks;

    this.inkBuffer = document.createElement('canvas');
    this.inkBuffer.width = PAGE_WIDTH;
    this.inkBuffer.height = PAGE_HEIGHT;
    this.inkCtx = this.inkBuffer.getContext('2d')!;

    this.scratchBuffer = document.createElement('canvas');
    this.scratchBuffer.width = PAGE_WIDTH;
    this.scratchBuffer.height = PAGE_HEIGHT;
    this.scratchCtx = this.scratchBuffer.getContext('2d')!;

    this.bindEvents();
    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(this.container);
    this.handleResize();
  }

  public setTool(tool: InkTool): void {
    this.tool = tool;
  }

  public setColor(color: string): void {
    this.color = color;
  }

  public setSize(size: number): void {
    this.size = size;
  }

  public setStylusOnlyMode(enabled: boolean): void {
    this.stylusOnlyMode = enabled;
  }

  public setTemplate(template: PaperTemplate): void {
    this.template = template;
    this.scheduleRender();
  }

  public loadPage(page: NotePage, template: PaperTemplate): void {
    this.cancelActiveStroke();
    this.page = {
      ...page,
      strokes: page.strokes.map((s) => ({ ...s, points: [...s.points] })),
    };
    this.template = template;
    this.undoStack = [];
    this.redoStack = [];
    this.legacyImg = null;
    this.emitHistory();

    if (this.page.legacyRasterDataUrl) {
      const img = new Image();
      img.onload = () => {
        if (this.page.id === page.id) {
          this.legacyImg = img;
          this.rebuildInkBuffer();
          this.scheduleRender();
        }
      };
      img.src = this.page.legacyRasterDataUrl;
    }

    this.rebuildInkBuffer();
    this.resetView();
  }

  public getStrokes(): Stroke[] {
    return this.page.strokes;
  }

  public canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  public canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  public undo(): void {
    if (this.undoStack.length === 0) return;
    this.redoStack.push(this.cloneStrokes(this.page.strokes));
    this.page.strokes = this.undoStack.pop()!;
    this.rebuildInkBuffer();
    this.scheduleRender();
    this.emitHistory();
    this.callbacks.onStrokesChange(this.page.strokes);
  }

  public redo(): void {
    if (this.redoStack.length === 0) return;
    this.undoStack.push(this.cloneStrokes(this.page.strokes));
    this.page.strokes = this.redoStack.pop()!;
    this.rebuildInkBuffer();
    this.scheduleRender();
    this.emitHistory();
    this.callbacks.onStrokesChange(this.page.strokes);
  }

  public clearPage(): void {
    if (this.page.strokes.length === 0 && !this.page.legacyRasterDataUrl) return;
    this.pushUndoSnapshot();
    this.page.strokes = [];
    this.page.legacyRasterDataUrl = undefined;
    this.legacyImg = null;
    this.rebuildInkBuffer();
    this.scheduleRender();
    this.callbacks.onStrokesChange(this.page.strokes);
  }

  public resetView(): void {
    this.zoom = 1;
    this.centerPage();
    this.callbacks.onZoomChange(Math.round(this.zoom * 100));
    this.scheduleRender();
  }

  public zoomBy(factor: number): void {
    const nextZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.zoom * factor));
    const cx = this.viewWidth * 0.5;
    const cy = this.viewHeight * 0.5;
    const ratio = nextZoom / this.zoom;
    this.panX = cx - (cx - this.panX) * ratio;
    this.panY = cy - (cy - this.panY) * ratio;
    this.zoom = nextZoom;
    this.clampPan();
    this.callbacks.onZoomChange(Math.round(this.zoom * 100));
    this.scheduleRender();
  }

  public generateThumbnail(maxWidth = 360): string | undefined {
    if (this.page.strokes.length === 0 && !this.legacyImg) return undefined;
    const scale = maxWidth / PAGE_WIDTH;
    const thumbCanvas = renderFullPageToOffscreen(
      this.page,
      this.template,
      this.legacyImg,
      scale
    );
    return thumbCanvas.toDataURL('image/jpeg', 0.78);
  }

  public exportPagePngDataUrl(scale = 1.5): string {
    const rendered = renderFullPageToOffscreen(
      this.page,
      this.template,
      this.legacyImg,
      scale
    );
    return rendered.toDataURL('image/png');
  }

  public hasVisibleInk(): boolean {
    return this.page.strokes.some((s) => s.tool !== 'eraser') || Boolean(this.legacyImg);
  }

  public destroy(): void {
    this.resizeObserver.disconnect();
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
  }

  private cloneStrokes(strokes: Stroke[]): Stroke[] {
    return strokes.map((s) => ({ ...s, points: s.points.map((p) => ({ ...p })) }));
  }

  private pushUndoSnapshot(): void {
    this.undoStack.push(this.cloneStrokes(this.page.strokes));
    if (this.undoStack.length > 60) {
      this.undoStack.shift();
    }
    this.redoStack = [];
    this.emitHistory();
  }

  private emitHistory(): void {
    this.callbacks.onHistoryChange(this.canUndo(), this.canRedo());
  }

  private handleResize(): void {
    const rect = this.container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.viewWidth = rect.width;
    this.viewHeight = rect.height;

    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);
    this.canvas.style.width = `${rect.width}px`;
    this.canvas.style.height = `${rect.height}px`;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Fit width with modest padding while keeping full height comfortable
    const padX = rect.width > 640 ? 32 : 12;
    const padY = rect.width > 640 ? 24 : 12;
    const scaleX = (rect.width - padX * 2) / PAGE_WIDTH;
    const scaleY = (rect.height - padY * 2) / PAGE_HEIGHT;
    this.fitScale = Math.max(0.25, Math.min(scaleX, Math.max(scaleY, scaleX * 0.85)));

    this.clampPan();
    this.scheduleRender();
  }

  private centerPage(): void {
    const effectiveScale = this.fitScale * this.zoom;
    const pageW = PAGE_WIDTH * effectiveScale;
    const pageH = PAGE_HEIGHT * effectiveScale;
    this.panX = (this.viewWidth - pageW) * 0.5;
    this.panY = pageH < this.viewHeight ? (this.viewHeight - pageH) * 0.5 : 16;
  }

  private clampPan(): void {
    const effectiveScale = this.fitScale * this.zoom;
    const pageW = PAGE_WIDTH * effectiveScale;
    const pageH = PAGE_HEIGHT * effectiveScale;

    if (pageW <= this.viewWidth) {
      this.panX = (this.viewWidth - pageW) * 0.5;
    } else {
      const margin = 48;
      this.panX = Math.min(margin, Math.max(this.viewWidth - pageW - margin, this.panX));
    }

    if (pageH <= this.viewHeight) {
      this.panY = (this.viewHeight - pageH) * 0.5;
    } else {
      const margin = 48;
      this.panY = Math.min(margin, Math.max(this.viewHeight - pageH - margin, this.panY));
    }
  }

  private screenToPage(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const scale = this.fitScale * this.zoom;
    return {
      x: (sx - this.panX) / scale,
      y: (sy - this.panY) / scale,
    };
  }

  private isInsidePage(x: number, y: number): boolean {
    return x >= -16 && x <= PAGE_WIDTH + 16 && y >= -16 && y <= PAGE_HEIGHT + 16;
  }

  private rebuildInkBuffer(): void {
    this.inkCtx.clearRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT);
    if (this.legacyImg) {
      this.inkCtx.drawImage(this.legacyImg, 0, 0, PAGE_WIDTH, PAGE_HEIGHT);
    }
    for (const stroke of this.page.strokes) {
      renderCompleteStroke(this.inkCtx, stroke, this.scratchBuffer);
    }
  }

  private scheduleRender(): void {
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.renderDisplay();
    });
  }

  private renderDisplay(): void {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.viewWidth, this.viewHeight);

    const scale = this.fitScale * this.zoom;
    const pageW = PAGE_WIDTH * scale;
    const pageH = PAGE_HEIGHT * scale;

    ctx.save();
    // Subtle paper drop shadow against the studio desk background
    ctx.shadowColor = 'rgba(0, 0, 0, 0.28)';
    ctx.shadowBlur = 24;
    ctx.shadowOffsetY = 8;
    ctx.fillStyle = '#FAF8F4';
    ctx.fillRect(this.panX, this.panY, pageW, pageH);
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(this.panX, this.panY, pageW, pageH);
    ctx.clip();

    ctx.translate(this.panX, this.panY);
    ctx.scale(scale, scale);

    drawPaperTemplate(ctx, PAGE_WIDTH, PAGE_HEIGHT, this.template);
    ctx.drawImage(this.inkBuffer, 0, 0, PAGE_WIDTH, PAGE_HEIGHT);

    // Live highlighter preview composited once over the ink buffer
    if (this.activeStroke && this.activeStroke.tool === 'highlighter') {
      ctx.save();
      ctx.globalCompositeOperation = 'multiply';
      ctx.globalAlpha = 0.32;
      ctx.drawImage(this.scratchBuffer, 0, 0, PAGE_WIDTH, PAGE_HEIGHT);
      ctx.restore();
    }

    ctx.restore();
  }

  private cancelActiveStroke(): void {
    if (!this.activeStroke) return;
    this.activeStroke = null;
    this.activeStrokePointerId = null;
    this.scratchCtx.clearRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT);
    this.rebuildInkBuffer();
    this.scheduleRender();
  }

  private bindEvents(): void {
    this.canvas.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    this.canvas.addEventListener('pointermove', (e) => this.onPointerMove(e));
    this.canvas.addEventListener('pointerup', (e) => this.onPointerUp(e));
    this.canvas.addEventListener('pointercancel', (e) => this.onPointerCancel(e));
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    // Wheel zoom / vertical scroll for desktop & trackpad
    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) {
          const factor = e.deltaY < 0 ? 1.1 : 0.9;
          this.zoomBy(factor);
        } else {
          this.panX -= e.deltaX;
          this.panY -= e.deltaY;
          this.clampPan();
          this.scheduleRender();
        }
      },
      { passive: false }
    );
  }

  private onPointerDown(e: PointerEvent): void {
    // Reject accidental wide palm touches
    if (
      e.pointerType === 'touch' &&
      (e.width > PALM_CONTACT_THRESHOLD_PX || e.height > PALM_CONTACT_THRESHOLD_PX)
    ) {
      return;
    }

    if (e.pointerType === 'touch') {
      this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.activeTouches.size === 2) {
        // Two-finger pinch-to-zoom & pan takes priority
        if (this.activeStroke && performance.now() - this.activeStrokeStartedAt < 180) {
          this.cancelActiveStroke();
        }
        this.isSingleTouchPanning = false;
        this.panPointerId = null;
        this.startPinch();
        return;
      }
      if (this.stylusOnlyMode) {
        // Single-finger touch pans the page when Stylus-Only mode is active
        this.isSingleTouchPanning = true;
        this.panPointerId = e.pointerId;
        this.panLast = { x: e.clientX, y: e.clientY };
        this.canvas.setPointerCapture(e.pointerId);
        return;
      }
    }

    // Only primary button or stylus eraser button starts a stroke
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (this.isPinching || this.activeStrokePointerId !== null) return;

    const pt = this.screenToPage(e.clientX, e.clientY);
    if (!this.isInsidePage(pt.x, pt.y)) {
      // Allow dragging outside page to pan
      this.isSingleTouchPanning = true;
      this.panPointerId = e.pointerId;
      this.panLast = { x: e.clientX, y: e.clientY };
      this.canvas.setPointerCapture(e.pointerId);
      return;
    }

    this.canvas.setPointerCapture(e.pointerId);

    // Support stylus hardware eraser button (buttons === 32 or button === 5)
    const effectiveTool: InkTool =
      e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32) === 32)
        ? 'eraser'
        : this.tool;

    const pressure = clampPressure(e.pressure, e.pointerType);
    this.lastPressure = pressure;
    this.activeStrokePointerId = e.pointerId;
    this.activeStrokeStartedAt = performance.now();

    const firstPoint: StrokePoint = {
      x: pt.x,
      y: pt.y,
      p: pressure,
      t: 0,
    };

    const recordingOffsetMs = this.callbacks.getRecordingOffsetMs?.();
    this.activeStroke = {
      id: createId('stroke'),
      tool: effectiveTool,
      color: this.color,
      size: this.size,
      points: [firstPoint],
      ...(recordingOffsetMs !== undefined ? { recordingOffsetMs } : {}),
    };

    if (effectiveTool === 'highlighter') {
      this.scratchCtx.clearRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT);
      renderStrokePath(this.scratchCtx, this.activeStroke);
    } else {
      this.inkCtx.save();
      this.inkCtx.globalCompositeOperation =
        effectiveTool === 'eraser' ? 'destination-out' : 'source-over';
      this.inkCtx.fillStyle = this.color;
      const r = computeStrokeWidth(this.size, pressure, effectiveTool) * 0.5;
      this.inkCtx.beginPath();
      this.inkCtx.arc(firstPoint.x, firstPoint.y, r, 0, Math.PI * 2);
      this.inkCtx.fill();
      this.inkCtx.restore();
    }

    this.scheduleRender();
  }

  private onPointerMove(e: PointerEvent): void {
    if (e.pointerType === 'touch' && this.activeTouches.has(e.pointerId)) {
      this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.isPinching && this.activeTouches.size >= 2) {
        this.updatePinch();
        return;
      }
    }

    if (this.isSingleTouchPanning && e.pointerId === this.panPointerId) {
      this.panX += e.clientX - this.panLast.x;
      this.panY += e.clientY - this.panLast.y;
      this.panLast = { x: e.clientX, y: e.clientY };
      this.clampPan();
      this.scheduleRender();
      return;
    }

    if (!this.activeStroke || e.pointerId !== this.activeStrokePointerId) return;

    const events =
      typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
    const samples = events.length > 0 ? events : [e];

    for (const ev of samples) {
      const pos = this.screenToPage(ev.clientX, ev.clientY);
      const pts = this.activeStroke.points;
      const prev = pts[pts.length - 1];
      const dx = pos.x - prev.x;
      const dy = pos.y - prev.y;
      if (dx * dx + dy * dy < 1.2) continue; // Filter sub-pixel jitter

      const rawP = clampPressure(ev.pressure, ev.pointerType);
      this.lastPressure = smoothPressure(this.lastPressure, rawP);

      const nextPt: StrokePoint = {
        x: pos.x,
        y: pos.y,
        p: this.lastPressure,
        t: Math.round(performance.now() - this.activeStrokeStartedAt),
      };
      pts.push(nextPt);

      if (this.activeStroke.tool === 'highlighter') {
        this.scratchCtx.clearRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT);
        renderStrokePath(this.scratchCtx, this.activeStroke);
      } else {
        this.inkCtx.save();
        this.inkCtx.globalCompositeOperation =
          this.activeStroke.tool === 'eraser' ? 'destination-out' : 'source-over';
        if (pts.length === 2) {
          this.inkCtx.strokeStyle = this.activeStroke.color;
          this.inkCtx.lineCap = 'round';
          this.inkCtx.lineWidth = computeStrokeWidth(
            this.activeStroke.size,
            (pts[0].p + pts[1].p) * 0.5,
            this.activeStroke.tool
          );
          this.inkCtx.beginPath();
          this.inkCtx.moveTo(pts[0].x, pts[0].y);
          this.inkCtx.lineTo((pts[0].x + pts[1].x) * 0.5, (pts[0].y + pts[1].y) * 0.5);
          this.inkCtx.stroke();
        } else if (pts.length >= 3) {
          const n = pts.length;
          drawSmoothSegment(
            this.inkCtx,
            pts[n - 3],
            pts[n - 2],
            pts[n - 1],
            this.activeStroke.tool,
            this.activeStroke.color,
            this.activeStroke.size
          );
        }
        this.inkCtx.restore();
      }
    }

    this.scheduleRender();
  }

  private onPointerUp(e: PointerEvent): void {
    this.activeTouches.delete(e.pointerId);
    if (this.isPinching && this.activeTouches.size < 2) {
      this.isPinching = false;
    }
    if (this.isSingleTouchPanning && e.pointerId === this.panPointerId) {
      this.isSingleTouchPanning = false;
      this.panPointerId = null;
      return;
    }

    if (!this.activeStroke || e.pointerId !== this.activeStrokePointerId) return;

    const finished = this.activeStroke;
    this.activeStroke = null;
    this.activeStrokePointerId = null;

    // Commit final tail segment or highlighter layer onto inkBuffer
    if (finished.tool === 'highlighter') {
      this.inkCtx.save();
      this.inkCtx.globalCompositeOperation = 'multiply';
      this.inkCtx.globalAlpha = 0.32;
      this.inkCtx.drawImage(this.scratchBuffer, 0, 0);
      this.inkCtx.restore();
      this.scratchCtx.clearRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT);
    } else if (finished.points.length >= 2) {
      const n = finished.points.length;
      const pPrev = finished.points[n - 2];
      const pLast = finished.points[n - 1];
      this.inkCtx.save();
      this.inkCtx.globalCompositeOperation =
        finished.tool === 'eraser' ? 'destination-out' : 'source-over';
      this.inkCtx.strokeStyle = finished.color;
      this.inkCtx.lineCap = 'round';
      this.inkCtx.lineWidth = computeStrokeWidth(
        finished.size,
        (pPrev.p + pLast.p) * 0.5,
        finished.tool
      );
      this.inkCtx.beginPath();
      this.inkCtx.moveTo((pPrev.x + pLast.x) * 0.5, (pPrev.y + pLast.y) * 0.5);
      this.inkCtx.lineTo(pLast.x, pLast.y);
      this.inkCtx.stroke();
      this.inkCtx.restore();
    }

    this.pushUndoSnapshot();
    this.page.strokes.push(finished);
    this.scheduleRender();
    this.callbacks.onStrokesChange(this.page.strokes);
  }

  private onPointerCancel(e: PointerEvent): void {
    this.activeTouches.delete(e.pointerId);
    if (this.activeTouches.size < 2) this.isPinching = false;
    if (e.pointerId === this.panPointerId) {
      this.isSingleTouchPanning = false;
      this.panPointerId = null;
    }
    if (e.pointerId === this.activeStrokePointerId) {
      this.cancelActiveStroke();
    }
  }

  private startPinch(): void {
    const pts = Array.from(this.activeTouches.values());
    if (pts.length < 2) return;
    this.isPinching = true;
    this.pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
    this.pinchStartZoom = this.zoom;
    const rect = this.canvas.getBoundingClientRect();
    this.pinchStartMid = {
      x: (pts[0].x + pts[1].x) * 0.5 - rect.left,
      y: (pts[0].y + pts[1].y) * 0.5 - rect.top,
    };
    this.pinchStartPan = { x: this.panX, y: this.panY };
  }

  private updatePinch(): void {
    const pts = Array.from(this.activeTouches.values());
    if (pts.length < 2) return;
    const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
    const rect = this.canvas.getBoundingClientRect();
    const midX = (pts[0].x + pts[1].x) * 0.5 - rect.left;
    const midY = (pts[0].y + pts[1].y) * 0.5 - rect.top;

    const nextZoom = Math.min(
      MAX_ZOOM,
      Math.max(MIN_ZOOM, this.pinchStartZoom * (dist / this.pinchStartDist))
    );
    const ratio = nextZoom / this.pinchStartZoom;

    this.zoom = nextZoom;
    this.panX = midX - (this.pinchStartMid.x - this.pinchStartPan.x) * ratio;
    this.panY = midY - (this.pinchStartMid.y - this.pinchStartPan.y) * ratio;
    this.clampPan();
    this.callbacks.onZoomChange(Math.round(this.zoom * 100));
    this.scheduleRender();
  }
}
