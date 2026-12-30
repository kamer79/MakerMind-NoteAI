export const SCHEMA_VERSION = 3 as const;

/** Logical coordinate dimensions for each notebook page (3:4 ratio, lossless across rotations). */
export const PAGE_WIDTH = 1200;
export const PAGE_HEIGHT = 1600;

export type InkTool = 'pen' | 'highlighter' | 'eraser';
export type PaperTemplate = 'blank' | 'ruled' | 'grid' | 'dot';
export type ThemeMode = 'dark' | 'light';
export type AiProvider = 'offline' | 'gemini' | 'openai' | 'ollama';
export type WhisperModelId =
  | 'Xenova/whisper-tiny'
  | 'Xenova/whisper-tiny.en'
  | 'Xenova/whisper-base';

export interface StrokePoint {
  x: number;
  y: number;
  /** Normalized stylus pressure [0.05..1]. */
  p: number;
  /** Relative timestamp in ms from stroke start. */
  t: number;
}

export interface Stroke {
  id: string;
  tool: InkTool;
  color: string;
  size: number;
  points: StrokePoint[];
  /** Optional offset in ms into an active meeting recording when this stroke began. */
  recordingOffsetMs?: number;
}

export interface NotePage {
  id: string;
  strokes: Stroke[];
  /** Preserves legacy v0.2 raster PNG snapshots migrated from localStorage. */
  legacyRasterDataUrl?: string;
}

export interface Note {
  id: string;
  schemaVersion: typeof SCHEMA_VERSION;
  title: string;
  createdAt: string;
  updatedAt: string;
  paperTemplate: PaperTemplate;
  pages: NotePage[];
  activePageIndex: number;
  transcript: string;
  summary: string;
  thumbnailDataUrl?: string;
  audioClipIds: string[];
}

export interface AudioClip {
  id: string;
  noteId: string;
  createdAt: string;
  durationMs: number;
  mimeType: string;
  blob: Blob;
  transcribed?: boolean;
}

export interface AppSettings {
  theme: ThemeMode;
  stylusOnlyMode: boolean;
  defaultTemplate: PaperTemplate;
  whisperModel: WhisperModelId;
  whisperLanguage: string;
  aiProvider: AiProvider;
  geminiApiKey: string;
  geminiModel: string;
  openaiBaseUrl: string;
  openaiApiKey: string;
  openaiModel: string;
  includeHandwritingInAi: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  stylusOnlyMode: false,
  defaultTemplate: 'ruled',
  whisperModel: 'Xenova/whisper-tiny',
  whisperLanguage: 'auto',
  aiProvider: 'offline',
  geminiApiKey: '',
  geminiModel: 'gemini-helium',
  openaiBaseUrl: 'https://api.openai.com/v1',
  openaiApiKey: '',
  openaiModel: 'gpt-4o-mini',
  includeHandwritingInAi: true,
};

export interface ExportBundleV3 {
  app: 'MakerMind NoteAI';
  schemaVersion: typeof SCHEMA_VERSION;
  exportedAt: string;
  notes: Note[];
}

export function createId(prefix = ''): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return prefix ? `${prefix}_${rand}` : rand;
}

export function createBlankPage(): NotePage {
  return {
    id: createId('page'),
    strokes: [],
  };
}

export function createBlankNote(defaultTemplate: PaperTemplate = 'ruled'): Note {
  const now = new Date().toISOString();
  return {
    id: createId('note'),
    schemaVersion: SCHEMA_VERSION,
    title: 'Untitled Note',
    createdAt: now,
    updatedAt: now,
    paperTemplate: defaultTemplate,
    pages: [createBlankPage()],
    activePageIndex: 0,
    transcript: '',
    summary: '',
    audioClipIds: [],
  };
}
