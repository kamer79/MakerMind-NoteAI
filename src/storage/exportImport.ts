import {
  SCHEMA_VERSION,
  createBlankPage,
  createId,
  type ExportBundleV3,
  type InkTool,
  type Note,
  type NotePage,
  type PaperTemplate,
  type Stroke,
  type StrokePoint,
} from '../types';

const VALID_TEMPLATES = new Set<PaperTemplate>(['blank', 'ruled', 'grid', 'dot']);
const VALID_TOOLS = new Set<InkTool>(['pen', 'highlighter', 'eraser']);

export function buildExportBundle(notes: Note[]): ExportBundleV3 {
  return {
    app: 'MakerMind NoteAI',
    schemaVersion: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    notes,
  };
}

export function buildNoteMarkdown(note: Note): string {
  const lines: string[] = [
    `# ${note.title || 'Untitled Note'}`,
    '',
    `- **Created:** ${new Date(note.createdAt).toLocaleString()}`,
    `- **Updated:** ${new Date(note.updatedAt).toLocaleString()}`,
    `- **Pages:** ${note.pages.length}`,
    '',
  ];

  if (note.summary.trim()) {
    lines.push('## AI Summary', '', note.summary.trim(), '');
  }
  if (note.transcript.trim()) {
    lines.push('## Transcript / Notes', '', note.transcript.trim(), '');
  }
  if (!note.summary.trim() && !note.transcript.trim()) {
    lines.push('_Handwritten note — no text transcript recorded._', '');
  }
  return lines.join('\n');
}

function sanitizePoints(raw: unknown): StrokePoint[] {
  if (!Array.isArray(raw)) return [];
  const pts: StrokePoint[] = [];
  for (const p of raw) {
    if (
      p &&
      typeof p === 'object' &&
      typeof (p as StrokePoint).x === 'number' &&
      typeof (p as StrokePoint).y === 'number' &&
      Number.isFinite((p as StrokePoint).x) &&
      Number.isFinite((p as StrokePoint).y)
    ) {
      pts.push({
        x: (p as StrokePoint).x,
        y: (p as StrokePoint).y,
        p:
          typeof (p as StrokePoint).p === 'number' && Number.isFinite((p as StrokePoint).p)
            ? Math.min(1, Math.max(0.05, (p as StrokePoint).p))
            : 0.5,
        t:
          typeof (p as StrokePoint).t === 'number' && Number.isFinite((p as StrokePoint).t)
            ? (p as StrokePoint).t
            : 0,
      });
    }
  }
  return pts;
}

function sanitizeStrokes(raw: unknown): Stroke[] {
  if (!Array.isArray(raw)) return [];
  const strokes: Stroke[] = [];
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue;
    const candidate = s as Partial<Stroke>;
    const tool: InkTool =
      candidate.tool && VALID_TOOLS.has(candidate.tool) ? candidate.tool : 'pen';
    const points = sanitizePoints(candidate.points);
    if (points.length === 0) continue;
    strokes.push({
      id: typeof candidate.id === 'string' && candidate.id ? candidate.id : createId('stroke'),
      tool,
      color: typeof candidate.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(candidate.color)
        ? candidate.color
        : '#1a1f2e',
      size:
        typeof candidate.size === 'number' && Number.isFinite(candidate.size)
          ? Math.min(48, Math.max(1, candidate.size))
          : 4,
      points,
      ...(typeof candidate.recordingOffsetMs === 'number'
        ? { recordingOffsetMs: candidate.recordingOffsetMs }
        : {}),
    });
  }
  return strokes;
}

function sanitizePage(raw: unknown): NotePage {
  if (!raw || typeof raw !== 'object') return createBlankPage();
  const p = raw as Partial<NotePage>;
  const page: NotePage = {
    id: typeof p.id === 'string' && p.id ? p.id : createId('page'),
    strokes: sanitizeStrokes(p.strokes),
  };
  if (
    typeof p.legacyRasterDataUrl === 'string' &&
    p.legacyRasterDataUrl.startsWith('data:image/')
  ) {
    page.legacyRasterDataUrl = p.legacyRasterDataUrl;
  }
  return page;
}

function normalizeImportedNote(raw: unknown): Note | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const now = new Date().toISOString();

  // Handle legacy v0.2 single-note export format: { id, date, transcript, summary, canvas }
  if (!Array.isArray(obj.pages) && ('canvas' in obj || 'transcript' in obj || 'date' in obj)) {
    const page = createBlankPage();
    if (typeof obj.canvas === 'string' && obj.canvas.startsWith('data:image/')) {
      page.legacyRasterDataUrl = obj.canvas;
    }
    const dateVal =
      typeof obj.date === 'string' && !Number.isNaN(Date.parse(obj.date))
        ? new Date(obj.date).toISOString()
        : now;
    const transcript = typeof obj.transcript === 'string' ? obj.transcript : '';
    const firstLine = transcript.trim().split('\n')[0]?.slice(0, 48);
    return {
      id: createId('note'),
      schemaVersion: SCHEMA_VERSION,
      title:
        typeof obj.title === 'string' && obj.title.trim()
          ? obj.title.trim().slice(0, 120)
          : firstLine || 'Imported Note',
      createdAt: dateVal,
      updatedAt: now,
      paperTemplate: 'blank',
      pages: [page],
      activePageIndex: 0,
      transcript,
      summary: typeof obj.summary === 'string' ? obj.summary : '',
      thumbnailDataUrl: page.legacyRasterDataUrl,
      audioClipIds: [],
    };
  }

  const pages = Array.isArray(obj.pages) && obj.pages.length > 0
    ? obj.pages.map(sanitizePage)
    : [createBlankPage()];

  const template =
    typeof obj.paperTemplate === 'string' && VALID_TEMPLATES.has(obj.paperTemplate as PaperTemplate)
      ? (obj.paperTemplate as PaperTemplate)
      : 'ruled';

  const createdAt =
    typeof obj.createdAt === 'string' && !Number.isNaN(Date.parse(obj.createdAt))
      ? new Date(obj.createdAt).toISOString()
      : now;

  return {
    id: createId('note'),
    schemaVersion: SCHEMA_VERSION,
    title:
      typeof obj.title === 'string' && obj.title.trim()
        ? obj.title.trim().slice(0, 120)
        : 'Imported Note',
    createdAt,
    updatedAt: now,
    paperTemplate: template,
    pages,
    activePageIndex: 0,
    transcript: typeof obj.transcript === 'string' ? obj.transcript : '',
    summary: typeof obj.summary === 'string' ? obj.summary : '',
    thumbnailDataUrl:
      typeof obj.thumbnailDataUrl === 'string' && obj.thumbnailDataUrl.startsWith('data:image/')
        ? obj.thumbnailDataUrl
        : undefined,
    audioClipIds: [],
  };
}

/**
 * Parses and validates an imported JSON string (supports v0.3 bundle, v0.3 single note,
 * and legacy v0.2 single note exports).
 */
export function parseImportedJson(jsonText: string): Note[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('Invalid JSON file.');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Unsupported note file structure.');
  }

  const obj = parsed as Record<string, unknown>;
  const rawList: unknown[] = Array.isArray(obj.notes)
    ? obj.notes
    : Array.isArray(parsed)
      ? parsed
      : [parsed];

  const validNotes: Note[] = [];
  for (const item of rawList) {
    const normalized = normalizeImportedNote(item);
    if (normalized) validNotes.push(normalized);
  }

  if (validNotes.length === 0) {
    throw new Error('No valid MakerMind notes found in file.');
  }
  return validNotes;
}

export function triggerFileDownload(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Defer revocation so mobile browsers finish reading the blob URL
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
