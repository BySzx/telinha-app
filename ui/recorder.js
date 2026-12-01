import { Muxer, ArrayBufferTarget } from './vendor/mp4-muxer.mjs';

const KEEP_US = 75_000_000;
const KEY_EVERY_US = 2_000_000;
const MAX_W = 1280;
const MAX_H = 720;
const FPS = 30;
const VIDEO_CANDIDATES = [
  { muxer: 'avc', codec: 'avc1.640028', extra: { avc: { format: 'avc' } } },
  { muxer: 'avc', codec: 'avc1.4d0028', extra: { avc: { format: 'avc' } } },
  { muxer: 'avc', codec: 'avc1.42e028', extra: { avc: { format: 'avc' } } },
  { muxer: 'vp9', codec: 'vp09.00.31.08', extra: {} },
];

export const recordingSupported =
  typeof VideoEncoder !== 'undefined' && typeof MediaStreamTrackProcessor !== 'undefined' && typeof AudioEncoder !== 'undefined';

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

function fit(width, height) {
  const scale = Math.min(1, MAX_W / width, MAX_H / height);
  return { width: even(width * scale), height: even(height * scale) };
}

async function pickVideoConfig(width, height, bitrate) {
  for (const c of VIDEO_CANDIDATES) {
    for (const hardwareAcceleration of ['prefer-hardware', 'no-preference']) {
      const config = { codec: c.codec, width, height, bitrate, framerate: FPS, latencyMode: 'realtime', hardwareAcceleration, ...c.extra };
      try {
        const { supported } = await VideoEncoder.isConfigSupported(config);
        if (supported) return { config, muxer: c.muxer };
      } catch {}
    }
  }
  return null;
}

export class StreamBuffer {
  constructor(stream, { bitrate = 4_000_000 } = {}) {
    this.bitrate = bitrate;
    this.video = [];
    this.audio = [];
    this.videoMeta = null;
    this.audioMeta = null;
    this.size = null;
    this.muxCodec = null;
    this.closed = false;
    this.readers = [];
    const [videoTrack] = stream.getVideoTracks();
    const [audioTrack] = stream.getAudioTracks();
    if (videoTrack) this.#runVideo(videoTrack.clone());
    if (audioTrack) this.#runAudio(audioTrack.clone());
    else {
      const onAdd = ({ track }) => {
        if (track.kind !== 'audio' || this.closed) return;
        stream.removeEventListener('addtrack', onAdd);
        this.#runAudio(track.clone());
      };
      stream.addEventListener('addtrack', onAdd);
    }
  }

  get seconds() {
    if (this.video.length < 2) return 0;
    return (this.video.at(-1).timestamp - this.video[0].timestamp) / 1e6;
  }

  async #runVideo(track) {
    this.tracks = [...(this.tracks ?? []), track];
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    this.readers.push(reader);
    let encoder = null;
    let configured = null;
    let lastKey = -Infinity;
    let pending = false;
    const make = async (frame) => {
      const size = fit(frame.displayWidth, frame.displayHeight);
      pending = true;
      const picked = await pickVideoConfig(size.width, size.height, this.bitrate);
      pending = false;
      if (!picked || this.closed) return false;
      encoder?.close();
      encoder = new VideoEncoder({
        output: (chunk, meta) => this.#pushVideo(chunk, meta),
        error: (err) => console.warn('rec video', err),
      });
      encoder.configure({ ...picked.config });
      configured = size;
      this.size = size;
      this.muxCodec = picked.muxer;
      this.video = [];
      this.audio = [];
      this.videoMeta = null;
      lastKey = -Infinity;
      return true;
    };
    try {
      for (;;) {
        const { value: frame, done } = await reader.read();
        if (done || this.closed) {
          frame?.close();
          break;
        }
        try {
          if (pending) continue;
          const size = fit(frame.displayWidth, frame.displayHeight);
          if (!configured || size.width !== configured.width || size.height !== configured.height) {
            if (!(await make(frame))) continue;
          }
          if (encoder.encodeQueueSize > 4) continue;
          const keyFrame = frame.timestamp - lastKey >= KEY_EVERY_US;
          if (keyFrame) lastKey = frame.timestamp;
          encoder.encode(frame, { keyFrame });
        } finally {
          frame.close();
        }
      }
    } catch (err) {
      console.warn('rec video loop', err);
    }
    try { encoder?.close(); } catch {}
  }

  async #runAudio(track) {
    this.tracks = [...(this.tracks ?? []), track];
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    this.readers.push(reader);
    let encoder = null;
    try {
      for (;;) {
        const { value: data, done } = await reader.read();
        if (done || this.closed) {
          data?.close();
          break;
        }
        try {
          if (!encoder) {
            const config = { codec: 'opus', sampleRate: data.sampleRate, numberOfChannels: Math.min(2, data.numberOfChannels), bitrate: 128_000 };
            const { supported } = await AudioEncoder.isConfigSupported(config).catch(() => ({ supported: false }));
            if (!supported) break;
            encoder = new AudioEncoder({
              output: (chunk, meta) => this.#pushAudio(chunk, meta, config),
              error: (err) => console.warn('rec audio', err),
            });
            encoder.configure(config);
          }
          encoder.encode(data);
        } finally {
          data.close();
        }
      }
    } catch (err) {
      console.warn('rec audio loop', err);
    }
    try { encoder?.close(); } catch {}
  }

  #pushVideo(chunk, meta) {
    if (meta?.decoderConfig) this.videoMeta = meta;
    if (!this.videoMeta) return;
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this.video.push({ type: chunk.type, timestamp: chunk.timestamp, data, meta: meta?.decoderConfig ? meta : null });
    const cutoff = chunk.timestamp - KEEP_US;
    let drop = 0;
    for (let i = 1; i < this.video.length; i++) {
      if (this.video[i].type === 'key' && this.video[i].timestamp <= cutoff) drop = i;
      if (this.video[i].timestamp > cutoff) break;
    }
    if (drop) this.video.splice(0, drop);
  }

  #pushAudio(chunk, meta, config) {
    if (!this.audioMeta) this.audioMeta = { config, meta };
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this.audio.push({ timestamp: chunk.timestamp, duration: chunk.duration ?? 20_000, data, meta: meta?.decoderConfig ? meta : null });
    const cutoff = chunk.timestamp - KEEP_US;
    let drop = 0;
    while (drop < this.audio.length && this.audio[drop].timestamp < cutoff) drop++;
    if (drop) this.audio.splice(0, drop);
  }

  exportClip(seconds) {
    const video = this.video;
    if (video.length < 2 || !this.size) return null;
    const end = video.at(-1).timestamp;
    let start = 0;
    for (let i = video.length - 1; i >= 0; i--) {
      if (video[i].type === 'key' && video[i].timestamp <= end - seconds * 1e6) {
        start = i;
        break;
      }
    }
    const frames = video.slice(start);
    const base = frames[0].timestamp;
    const audio = this.audioMeta ? this.audio.filter((a) => a.timestamp >= base && a.timestamp <= end) : [];
    const muxer = new Muxer({
      target: new ArrayBufferTarget(),
      video: { codec: this.muxCodec, width: this.size.width, height: this.size.height, frameRate: FPS },
      ...(audio.length && { audio: { codec: 'opus', numberOfChannels: this.audioMeta.config.numberOfChannels, sampleRate: this.audioMeta.config.sampleRate } }),
      fastStart: 'in-memory',
      firstTimestampBehavior: 'cross-track-offset',
    });
    frames.forEach((f, i) => {
      const next = frames[i + 1]?.timestamp ?? f.timestamp + 1e6 / FPS;
      muxer.addVideoChunkRaw(f.data, f.type, f.timestamp - base, Math.max(1, next - f.timestamp), i === 0 ? this.videoMeta : undefined);
    });
    audio.forEach((a, i) => {
      muxer.addAudioChunkRaw(a.data, 'key', a.timestamp - base, a.duration, i === 0 ? this.audioMeta.meta ?? undefined : undefined);
    });
    muxer.finalize();
    return {
      blob: new Blob([muxer.target.buffer], { type: 'video/mp4' }),
      seconds: (end - base) / 1e6,
    };
  }

  close() {
    this.closed = true;
    for (const reader of this.readers) reader.cancel().catch(() => {});
    for (const track of this.tracks ?? []) track.stop();
    this.video = [];
    this.audio = [];
  }
}

export function playOverlay(tile, blob, { label, rate = 1, startFromEnd = null, controls = false, onClose }) {
  tile.el.querySelector('.tile-overlay-player')?._close?.();
  const url = URL.createObjectURL(blob);
  const wrap = document.createElement('div');
  wrap.className = `tile-overlay-player${controls ? ' dvr' : ''}`;
  const video = document.createElement('video');
  video.src = url;
  video.autoplay = true;
  video.playsInline = true;
  video.controls = controls;
  video.playbackRate = rate;
  video.defaultPlaybackRate = rate;
  const badge = document.createElement('span');
  badge.className = 'overlay-badge';
  badge.textContent = label;
  wrap.append(video, badge);
  const close = () => {
    wrap.remove();
    URL.revokeObjectURL(url);
    onClose?.();
  };
  wrap._close = close;
  if (controls) {
    const live = document.createElement('button');
    live.type = 'button';
    live.className = 'btn btn-white overlay-live';
    live.textContent = 'Voltar ao vivo';
    live.addEventListener('click', close);
    wrap.append(live);
  } else video.addEventListener('ended', close, { once: true });
  video.addEventListener('loadedmetadata', () => {
    if (startFromEnd != null && Number.isFinite(video.duration)) video.currentTime = Math.max(0, video.duration - startFromEnd);
    video.play().catch(() => {});
  }, { once: true });
  tile.el.append(wrap);
  return close;
}
