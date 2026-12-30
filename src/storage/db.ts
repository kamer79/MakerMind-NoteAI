import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  DEFAULT_SETTINGS,
  SCHEMA_VERSION,
  createBlankPage,
  createId,
  type AppSettings,
  type AudioClip,
  type Note,
} from '../types';

const DB_NAME = 'makermind-noteai-db';
const DB_VERSION = 1;
const SETTINGS_KEY = 'app_settings';
const LEGACY_MIGRATION_FLAG = 'mm_v3_migrated';

interface NoteAIDBSchema extends DBSchema {
  notes: {
    key: string;
    value: Note;
    indexes: { 'by-updatedAt': string };
  };
  audioClips: {
    key: string;
    value: AudioClip;
    indexes: { 'by-noteId': string };
  };
  settings: {
    key: string;
    value: AppSettings;
  };
}

let dbPromise: Promise<IDBPDatabase<NoteAIDBSchema>> | null = null;

export function getDB(): Promise<IDBPDatabase<NoteAIDBSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<NoteAIDBSchema>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('notes')) {
          const noteStore = db.createObjectStore('notes', { keyPath: 'id' });
          noteStore.createIndex('by-updatedAt', 'updatedAt');
        }
        if (!db.objectStoreNames.contains('audioClips')) {
          const audioStore = db.createObjectStore('audioClips', { keyPath: 'id' });
          audioStore.createIndex('by-noteId', 'noteId');
        }
        if (!db.objectStoreNames.contains('settings')) {
          db.createObjectStore('settings');
        }
      },
    });
  }
  return dbPromise;
}

/** Used in tests to reset the cached DB handle between isolated runs. */
export async function resetDBConnectionForTests(): Promise<void> {
  if (dbPromise) {
    const db = await dbPromise;
    db.close();
    dbPromise = null;
  }
}

export async function listNotes(): Promise<Note[]> {
  const db = await getDB();
  const notes = await db.getAll('notes');
  return notes.sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );
}

export async function getNote(id: string): Promise<Note | undefined> {
  const db = await getDB();
  return db.get('notes', id);
}

export async function saveNote(note: Note): Promise<Note> {
  const db = await getDB();
  const updated: Note = {
    ...note,
    schemaVersion: SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
  };
  await db.put('notes', updated);
  return updated;
}

export async function deleteNote(id: string): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(['notes', 'audioClips'], 'readwrite');
  await tx.objectStore('notes').delete(id);
  const audioStore = tx.objectStore('audioClips');
  const clipKeys = await audioStore.index('by-noteId').getAllKeys(id);
  for (const key of clipKeys) {
    await audioStore.delete(key);
  }
  await tx.done;
}

export async function clearAllData(): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(['notes', 'audioClips'], 'readwrite');
  await tx.objectStore('notes').clear();
  await tx.objectStore('audioClips').clear();
  await tx.done;
}

export async function saveAudioClip(clip: AudioClip): Promise<AudioClip> {
  const db = await getDB();
  await db.put('audioClips', clip);
  return clip;
}

export async function getAudioClipsForNote(noteId: string): Promise<AudioClip[]> {
  const db = await getDB();
  const clips = await db.getAllFromIndex('audioClips', 'by-noteId', noteId);
  return clips.sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
}

export async function deleteAudioClip(clipId: string): Promise<void> {
  const db = await getDB();
  await db.delete('audioClips', clipId);
}

export async function getSettings(): Promise<AppSettings> {
  const db = await getDB();
  const stored = await db.get('settings', SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(stored ?? {}) };
}

export async function saveSettings(partial: Partial<AppSettings>): Promise<AppSettings> {
  const db = await getDB();
  const current = await getSettings();
  const merged: AppSettings = { ...current, ...partial };
  await db.put('settings', merged, SETTINGS_KEY);
  return merged;
}

export interface StorageStats {
  noteCount: number;
  audioClipCount: number;
  audioBytes: number;
  quotaBytes?: number;
  usageBytes?: number;
}

export async function getStorageStats(): Promise<StorageStats> {
  const db = await getDB();
  const [notes, clips] = await Promise.all([
    db.getAllKeys('notes'),
    db.getAll('audioClips'),
  ]);
  const audioBytes = clips.reduce((acc, c) => acc + (c.blob?.size ?? 0), 0);
  let quotaBytes: number | undefined;
  let usageBytes: number | undefined;
  if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      quotaBytes = est.quota;
      usageBytes = est.usage;
    } catch {
      // ignore if unsupported
    }
  }
  return {
    noteCount: notes.length,
    audioClipCount: clips.length,
    audioBytes,
    quotaBytes,
    usageBytes,
  };
}

/**
 * Seamlessly migrates legacy v0.2 notes stored in localStorage (`mm_note_*`)
 * into IndexedDB without data loss. Returns the number of migrated notes.
 */
export async function migrateLegacyLocalStorage(): Promise<number> {
  if (typeof localStorage === 'undefined') return 0;
  if (localStorage.getItem(LEGACY_MIGRATION_FLAG) === '1') return 0;

  const legacyKeys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key && key.startsWith('mm_note_')) {
      legacyKeys.push(key);
    }
  }

  let migrated = 0;
  const db = await getDB();

  for (const key of legacyKeys) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as {
        id?: string;
        date?: string;
        transcript?: string;
        summary?: string;
        canvas?: string;
      };
      const id = parsed.id ? String(parsed.id) : createId('note');
      const existing = await db.get('notes', id);
      if (existing) continue;

      const dateStr = parsed.date && !Number.isNaN(Date.parse(parsed.date))
        ? new Date(parsed.date).toISOString()
        : new Date().toISOString();

      const firstLine = (parsed.transcript || '').trim().split('\n')[0]?.slice(0, 48);
      const page = createBlankPage();
      if (typeof parsed.canvas === 'string' && parsed.canvas.startsWith('data:image/')) {
        page.legacyRasterDataUrl = parsed.canvas;
      }

      const note: Note = {
        id,
        schemaVersion: SCHEMA_VERSION,
        title: firstLine || 'Migrated Note',
        createdAt: dateStr,
        updatedAt: dateStr,
        paperTemplate: 'blank',
        pages: [page],
        activePageIndex: 0,
        transcript: typeof parsed.transcript === 'string' ? parsed.transcript : '',
        summary: typeof parsed.summary === 'string' ? parsed.summary : '',
        thumbnailDataUrl: page.legacyRasterDataUrl,
        audioClipIds: [],
      };
      await db.put('notes', note);
      migrated++;
    } catch {
      // Skip malformed legacy entries rather than blocking startup
    }
  }

  try {
    localStorage.setItem(LEGACY_MIGRATION_FLAG, '1');
  } catch {
    // Ignore if localStorage is full
  }
  return migrated;
}
