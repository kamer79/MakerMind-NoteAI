export interface RecordedAudioResult {
  blob: Blob;
  mimeType: string;
  durationMs: number;
}

const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
];

export function pickSupportedAudioMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const type of PREFERRED_MIME_TYPES) {
    if (MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export class MeetingRecorder {
  private mediaRecorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private levelRafId: number | null = null;
  private onLevel?: (level: number) => void;
  private onTick?: (elapsedMs: number) => void;
  private tickIntervalId: number | null = null;

  public isRecording(): boolean {
    return this.mediaRecorder !== null && this.mediaRecorder.state === 'recording';
  }

  public getElapsedMs(): number {
    if (!this.isRecording()) return 0;
    return Math.max(0, Date.now() - this.startedAt);
  }

  public async start(callbacks?: {
    onLevel?: (level: number) => void;
    onTick?: (elapsedMs: number) => void;
  }): Promise<void> {
    if (this.isRecording()) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone recording is not supported in this browser.');
    }

    this.onLevel = callbacks?.onLevel;
    this.onTick = callbacks?.onTick;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    this.stream = stream;

    const mimeType = pickSupportedAudioMimeType();
    const recorder = mimeType
      ? new MediaRecorder(stream, { mimeType })
      : new MediaRecorder(stream);

    this.chunks = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        this.chunks.push(e.data);
      }
    };

    this.mediaRecorder = recorder;
    this.startedAt = Date.now();
    recorder.start(500);

    // Optional live audio input meter
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        this.audioCtx = new AudioCtx();
        const source = this.audioCtx.createMediaStreamSource(stream);
        this.analyser = this.audioCtx.createAnalyser();
        this.analyser.fftSize = 256;
        source.connect(this.analyser);
        this.pumpLevel();
      }
    } catch {
      // Non-fatal: meter is optional
    }

    this.tickIntervalId = window.setInterval(() => {
      if (this.isRecording()) {
        this.onTick?.(this.getElapsedMs());
      }
    }, 250);
  }

  public stop(): Promise<RecordedAudioResult> {
    return new Promise((resolve, reject) => {
      const recorder = this.mediaRecorder;
      if (!recorder || recorder.state === 'inactive') {
        this.cleanupHardware();
        reject(new Error('No active recording.'));
        return;
      }

      const durationMs = Math.max(500, Date.now() - this.startedAt);
      const chosenMime = recorder.mimeType || pickSupportedAudioMimeType() || 'audio/webm';

      recorder.onstop = () => {
        const blob = new Blob(this.chunks, { type: chosenMime });
        this.chunks = [];
        this.cleanupHardware();
        resolve({ blob, mimeType: chosenMime, durationMs });
      };

      recorder.onerror = () => {
        this.cleanupHardware();
        reject(new Error('Recording failed unexpectedly.'));
      };

      recorder.stop();
    });
  }

  public abort(): void {
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.onstop = null;
      this.mediaRecorder.stop();
    }
    this.chunks = [];
    this.cleanupHardware();
  }

  private pumpLevel(): void {
    if (!this.analyser || !this.isRecording()) return;
    const data = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / data.length);
    this.onLevel?.(Math.min(1, rms * 4));
    this.levelRafId = requestAnimationFrame(() => this.pumpLevel());
  }

  private cleanupHardware(): void {
    if (this.tickIntervalId !== null) {
      clearInterval(this.tickIntervalId);
      this.tickIntervalId = null;
    }
    if (this.levelRafId !== null) {
      cancelAnimationFrame(this.levelRafId);
      this.levelRafId = null;
    }
    // Always stop all MediaStreamTracks so the tablet microphone indicator turns off immediately
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
      this.analyser = null;
    }
    this.mediaRecorder = null;
    this.onLevel?.(0);
  }
}

/**
 * Decodes any browser-recorded audio Blob (webm/mp4/ogg/wav) into 16 kHz mono Float32Array PCM
 * required by Whisper ASR models, avoiding fragile blob: URL decoding inside Web Workers.
 */
export async function decodeAudioBlobToPcm16k(blob: Blob): Promise<Float32Array> {
  const TARGET_RATE = 16000;
  const arrayBuffer = await blob.arrayBuffer();
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('Web Audio API is unavailable in this browser.');
  }

  const decodeCtx = new AudioCtx();
  try {
    const audioBuffer = await decodeCtx.decodeAudioData(arrayBuffer.slice(0));
    const frameCount = Math.max(1, Math.ceil(audioBuffer.duration * TARGET_RATE));
    const offlineCtx = new OfflineAudioContext(1, frameCount, TARGET_RATE);
    const source = offlineCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(offlineCtx.destination);
    source.start(0);
    const rendered = await offlineCtx.startRendering();
    // Copy into standalone Float32Array so its ArrayBuffer can be transferred to the Worker
    return new Float32Array(rendered.getChannelData(0));
  } finally {
    await decodeCtx.close().catch(() => {});
  }
}
