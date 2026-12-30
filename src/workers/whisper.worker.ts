/// <reference lib="webworker" />
import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';

// Cache downloaded model weights in browser Cache Storage for genuine offline reuse
env.allowLocalModels = false;
env.useBrowserCache = true;

type WorkerRequest =
  | {
      type: 'preload';
      requestId: string;
      modelId: string;
    }
  | {
      type: 'transcribe';
      requestId: string;
      modelId: string;
      language: string;
      pcm: Float32Array;
    };

export type WorkerResponse =
  | {
      type: 'progress';
      requestId: string;
      status: string;
      file?: string;
      progress?: number;
    }
  | {
      type: 'ready';
      requestId: string;
      modelId: string;
    }
  | {
      type: 'result';
      requestId: string;
      text: string;
      chunks?: Array<{ text: string; timestamp: [number, number | null] }>;
    }
  | {
      type: 'error';
      requestId: string;
      message: string;
    };

let cachedModelId: string | null = null;
let cachedPipeline: AutomaticSpeechRecognitionPipeline | null = null;

async function getTranscriber(
  modelId: string,
  requestId: string
): Promise<AutomaticSpeechRecognitionPipeline> {
  if (cachedPipeline && cachedModelId === modelId) {
    return cachedPipeline;
  }

  const hasWebGpu = typeof navigator !== 'undefined' && 'gpu' in navigator;

  const progressCallback = (info: {
    status?: string;
    file?: string;
    progress?: number;
  }) => {
    self.postMessage({
      type: 'progress',
      requestId,
      status: info.status ?? 'loading',
      file: info.file,
      progress: typeof info.progress === 'number' ? Math.round(info.progress) : undefined,
    } satisfies WorkerResponse);
  };

  // Prefer quantized WASM for broadest compatibility on tablets (MatePad / HarmonyOS / Android),
  // falling back cleanly if WebGPU isn't usable.
  const device = hasWebGpu ? 'wasm' : 'wasm';
  const createPipeline = pipeline as unknown as (
    task: 'automatic-speech-recognition',
    model: string,
    options: Record<string, unknown>
  ) => Promise<AutomaticSpeechRecognitionPipeline>;

  const asr = await createPipeline('automatic-speech-recognition', modelId, {
    dtype: 'q8',
    device,
    progress_callback: progressCallback,
  });

  cachedPipeline = asr;
  cachedModelId = modelId;
  return asr;
}

self.addEventListener('message', async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === 'preload') {
      await getTranscriber(msg.modelId, msg.requestId);
      self.postMessage({
        type: 'ready',
        requestId: msg.requestId,
        modelId: msg.modelId,
      } satisfies WorkerResponse);
      return;
    }

    if (msg.type === 'transcribe') {
      const transcriber = await getTranscriber(msg.modelId, msg.requestId);
      self.postMessage({
        type: 'progress',
        requestId: msg.requestId,
        status: 'transcribing',
      } satisfies WorkerResponse);

      const isEnglishOnly = msg.modelId.endsWith('.en');
      const options: Record<string, unknown> = {
        chunk_length_s: 30,
        stride_length_s: 5,
        return_timestamps: true,
      };
      if (!isEnglishOnly) {
        options.task = 'transcribe';
        if (msg.language && msg.language !== 'auto') {
          options.language = msg.language;
        }
      }

      const output = (await transcriber(msg.pcm, options)) as {
        text?: string;
        chunks?: Array<{ text: string; timestamp: [number, number | null] }>;
      };

      self.postMessage({
        type: 'result',
        requestId: msg.requestId,
        text: (output.text ?? '').trim(),
        chunks: output.chunks,
      } satisfies WorkerResponse);
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Whisper transcription worker failed.';
    self.postMessage({
      type: 'error',
      requestId: msg.requestId,
      message,
    } satisfies WorkerResponse);
  }
});
