import { decodeAudioBlobToPcm16k } from '../audio/recorder';
import { createId, type WhisperModelId } from '../types';
import type { WorkerResponse } from '../workers/whisper.worker';

export interface WhisperProgressEvent {
  status: string;
  file?: string;
  progress?: number;
}

export interface TranscriptionResult {
  text: string;
  chunks?: Array<{ text: string; timestamp: [number, number | null] }>;
}

class WhisperClient {
  private worker: Worker | null = null;
  private pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (reason: Error) => void;
      onProgress?: (ev: WhisperProgressEvent) => void;
    }
  >();

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('../workers/whisper.worker.ts', import.meta.url), {
        type: 'module',
      });
      this.worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
        const msg = event.data;
        const entry = this.pending.get(msg.requestId);
        if (!entry) return;

        if (msg.type === 'progress') {
          entry.onProgress?.({
            status: msg.status,
            file: msg.file,
            progress: msg.progress,
          });
          return;
        }

        this.pending.delete(msg.requestId);
        if (msg.type === 'error') {
          entry.reject(new Error(msg.message));
        } else if (msg.type === 'ready') {
          entry.resolve(msg.modelId);
        } else if (msg.type === 'result') {
          entry.resolve({ text: msg.text, chunks: msg.chunks } satisfies TranscriptionResult);
        }
      });

      this.worker.addEventListener('error', (err) => {
        for (const [, entry] of this.pending) {
          entry.reject(new Error(err.message || 'Whisper worker crashed.'));
        }
        this.pending.clear();
        this.worker?.terminate();
        this.worker = null;
      });
    }
    return this.worker;
  }

  public preloadModel(
    modelId: WhisperModelId,
    onProgress?: (ev: WhisperProgressEvent) => void
  ): Promise<string> {
    const worker = this.ensureWorker();
    const requestId = createId('req');
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: (v) => resolve(v as string),
        reject,
        onProgress,
      });
      worker.postMessage({ type: 'preload', requestId, modelId });
    });
  }

  public async transcribeBlob(
    blob: Blob,
    modelId: WhisperModelId,
    language: string,
    onProgress?: (ev: WhisperProgressEvent) => void
  ): Promise<TranscriptionResult> {
    onProgress?.({ status: 'decoding' });
    const pcm = await decodeAudioBlobToPcm16k(blob);
    const worker = this.ensureWorker();
    const requestId = createId('req');
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: (v) => resolve(v as TranscriptionResult),
        reject,
        onProgress,
      });
      worker.postMessage(
        { type: 'transcribe', requestId, modelId, language, pcm },
        [pcm.buffer]
      );
    });
  }
}

export const whisperClient = new WhisperClient();
