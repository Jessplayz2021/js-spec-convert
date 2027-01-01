// JS SPEC // CONVERT - decode a local File through a blob URL, scale each frame on a
// canvas and encode locally. Large inputs stay outside the JS heap.
import { canAccelerate, fastEncoder } from './fast-webm.js';
import { baseName, ConvertError, safeName } from './core.js';

export const RESOLUTIONS = Object.freeze(['original', '2160', '1440', '1080', '720', '480', '360']);
export const QUALITY = Object.freeze(['small', 'balanced', 'high']);
export const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
export const AUDIO_BITRATE = 128_000;

/** Target the short edge in either orientation. Encoders generally need even dimensions. */
export function videoDimensions(width, height, resolution) {
  if (![width, height].every((n) => Number.isSafeInteger(n) && n >= 2)) {
    throw new ConvertError('Choose a file with a readable video track.');
  }
  if (!RESOLUTIONS.includes(resolution)) throw new ConvertError('Choose a video resolution.');
  const scale = resolution === 'original' ? 1 : Math.min(1, Number(resolution) / Math.min(width, height));
  const even = (n) => Math.min(n - n % 2, Math.round(n * scale / 2) * 2);
  const size = { width: even(width), height: even(height) };
  if (Math.max(size.width, size.height) > 8192 || size.width * size.height > 16_777_216) {
    throw new ConvertError('This video is too large to draw. Choose a lower resolution.');
  }
  return size;
}

/** Target bits per second at up to 30 fps. The browser chooses the actual bitrate. */
export function videoBitrate(width, height, quality) {
  if (!QUALITY.includes(quality)) throw new ConvertError('Choose a video quality.');
  const bitsPerPixel = { small: 1.25, balanced: 2.5, high: 5 };
  return Math.round(Math.max(160_000, width * height) * bitsPerPixel[quality]);
}

/** File size limits on offer, in bytes. 0 is no limit. */
export const VIDEO_LIMITS = Object.freeze([0, 5, 10, 25, 50, 100, 250].map((mb) => mb * 1_000_000));

/**
 * The bitrates that should bring `duration` seconds in under `targetBytes`, with some headroom
 * because encoders drift: { video, audio } in bits per second. The quality's own rate is the most
 * it uses. `squeeze` below 1 asks for less, for a second try.
 */
export function plannedRates({ width, height }, duration, { quality, audio = true, targetBytes = 0, squeeze = 1 }) {
  const wanted = videoBitrate(width, height, quality);
  if (!targetBytes) return { video: wanted, audio: audio ? AUDIO_BITRATE : 0 };
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new ConvertError("This video doesn't say how long it is, so CONVERT can't aim for a file size. Choose Any size.");
  }
  const total = targetBytes * 8 * 0.9 * squeeze / duration;
  const sound = audio ? Math.round(Math.min(AUDIO_BITRATE, Math.max(32_000, total * 0.15))) : 0;
  const video = Math.round(Math.min(wanted, total - sound));
  if (video < 50_000) throw new ConvertError('This video is too long for that file size. Pick a bigger one.');
  return { video, audio: sound };
}

// Prefer H.264 with AAC for MP4 where available. Some Chromium builds only encode Opus.
function recordingType(format, audio, recorder) {
  const types = format === 'mp4'
    ? (audio ? ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4;codecs=avc1,opus'] : ['video/mp4;codecs=avc1'])
    : [audio ? 'video/webm;codecs=vp8,opus' : 'video/webm;codecs=vp8'];
  return types.find((type) => recorder.isTypeSupported(type));
}

export function videoFormats(win = globalThis) {
  if (!win.HTMLCanvasElement?.prototype.captureStream || !win.HTMLVideoElement?.prototype.requestVideoFrameCallback ||
      !win.MediaRecorder?.isTypeSupported) return [];
  return ['mp4', 'webm'].filter((format) => recordingType(format, true, win.MediaRecorder));
}

const cancelled = () => new DOMException('Video export cancelled.', 'AbortError');
const encodeError = () => new ConvertError('This browser could not save the video. Try another format or a lower resolution.');

/** onProgress receives a fraction from 0 to 1. Stop with an AbortSignal. */
export async function resizeVideo(file, {
  resolution = '1080', quality = 'balanced', format = 'webm', audio = true, fast = false, signal, onProgress, maxBytes = MAX_VIDEO_BYTES,
  targetBytes = 0, squeeze = 1,
} = {}, env = globalThis) {
  if (signal?.aborted) throw cancelled();
  if (!(file instanceof Blob) || !file.size) throw new ConvertError('Choose a video file.');
  if (!videoFormats(env).includes(format)) throw new ConvertError('Choose an available recording format in a recent browser.');
  if (fast && (format !== 'webm' || audio || !canAccelerate(env))) {
    throw new ConvertError('Fast export requires silent WebM and a browser with WebCodecs.');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_VIDEO_BYTES) {
    throw new ConvertError('The export limit has been reached.');
  }
  const { document, MediaRecorder, URL } = env;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  const canvas = document.createElement('canvas');
  const url = URL.createObjectURL(file);
  const chunks = [];
  let bytes = 0;
  let hasAudio = false;
  let stream, source, recorder, frame, timer, accelerated, fastBlob;
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  try {
    await new Promise((resolve, reject) => {
      function watchProgress() {
        clearTimeout(timer);
        timer = setTimeout(() => reject(new ConvertError('Video export stalled. Try a shorter clip or another format.')), 30_000);
      }
      // Hidden tabs can suspend frame callbacks while audio continues, producing a frozen video.
      function checkVisible() {
        if (document.hidden) reject(new ConvertError('Export stopped. Keep this tab visible while exporting a video.'));
      }
      document.addEventListener('visibilitychange', checkVisible, options);
      signal?.addEventListener('abort', () => reject(cancelled()), options);
      video.onerror = () => reject(new ConvertError('This browser could not play the video. Try a different file.'));
      video.ontimeupdate = () => {
        watchProgress();
        // Browser-recorded WebM can have an unknown duration until playback ends.
        if (Number.isFinite(video.duration) && video.duration > 0) {
          onProgress?.(Math.min(0.99, video.currentTime / video.duration));
        }
      };
      video.onloadeddata = () => {
        try {
          const { width, height } = videoDimensions(video.videoWidth, video.videoHeight, resolution);
          const rates = plannedRates({ width, height }, video.duration, { quality, audio, targetBytes, squeeze });
          const videoBitsPerSecond = rates.video;
          canvas.width = width;
          canvas.height = height;
          const context = canvas.getContext('2d', { alpha: false });
          if (!context) throw encodeError();
          function draw() {
            try {
              context.drawImage(video, 0, 0, width, height);
              frame = video.requestVideoFrameCallback(draw);
            } catch {
              reject(encodeError());
            }
          }
          if (fast) {
            accelerated = fastEncoder({ env, video, canvas, context, bitrate: videoBitsPerSecond, limit: maxBytes, reject });
            accelerated.configure();
            function advance(_, metadata) {
              try {
                accelerated.draw(metadata.mediaTime);
                frame = video.requestVideoFrameCallback(advance);
              } catch (error) {
                reject(error);
              }
            }
            accelerated.draw(0);
            frame = video.requestVideoFrameCallback(advance);
            video.onended = () => {
              video.cancelVideoFrameCallback(frame);
              frame = undefined;
              accelerated.finish().then((data) => { fastBlob = data; resolve(); }, reject);
            };
            video.play().catch(() => reject(encodeError()));
            return;
          }
          stream = canvas.captureStream(30);
          if (audio) {
            const capture = video.captureStream || video.mozCaptureStream;
            if (!capture) throw new ConvertError('This browser cannot keep audio. Turn off audio or use Edge or Chrome.');
            source = capture.call(video);
            const [track] = source.getAudioTracks();
            if (track) stream.addTrack(track);
          }
          hasAudio = stream.getAudioTracks().length > 0;
          const mimeType = recordingType(format, hasAudio, MediaRecorder);
          if (!mimeType) throw encodeError();
          recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond, audioBitsPerSecond: rates.audio || AUDIO_BITRATE });
          recorder.onerror = () => reject(encodeError());
          recorder.ondataavailable = ({ data }) => {
            bytes += data.size;
            if (bytes > maxBytes) {
              reject(new ConvertError('The output exceeded the available space. Try a smaller batch, lower quality or resolution.'));
            } else if (data.size) {
              chunks.push(data);
            }
          };
          recorder.onstop = () => {
            if (video.ended && bytes > 0) resolve();
            else reject(encodeError());
          };
          video.onended = () => {
            if (recorder.state === 'recording') recorder.stop();
          };
          // Loading the first 4K frame can take time. Start both tracks when playback
          // actually begins, so the recorder does not encode startup time as a still.
          video.onplaying = () => {
            video.onplaying = null;
            try {
              recorder.start(1000);
              draw();
            } catch {
              reject(encodeError());
            }
          };
          video.play().catch(() => reject(new ConvertError('The video could not start. Try playing the original first.')));
        } catch (error) {
          reject(error);
        }
      };
      checkVisible();
      watchProgress();
      onProgress?.(0);
      video.src = url;
    });
    const mime = `video/${format}`;
    const blob = fastBlob ?? new Blob(chunks, { type: mime });
    // Leave room for the suffix even when the input already reaches safeName's length limit.
    const suffix = `-${Math.min(canvas.width, canvas.height)}p.${format}`;
    const name = safeName(baseName(file.name).slice(0, 120 - suffix.length) + suffix);
    onProgress?.(1);
    const duration = Number.isFinite(video.duration) ? video.duration : video.currentTime;
    return { blob, name, width: canvas.width, height: canvas.height, duration, mime, hasAudio };
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    if (error instanceof ConvertError) throw error;
    throw encodeError();
  } finally {
    listeners.abort();
    clearTimeout(timer);
    video.onloadeddata = video.onplaying = video.onerror = video.ontimeupdate = video.onended = null;
    if (frame !== undefined) video.cancelVideoFrameCallback(frame);
    accelerated?.close();
    if (recorder) {
      recorder.onerror = recorder.ondataavailable = recorder.onstop = null;
      if (recorder.state !== 'inactive') recorder.stop();
    }
    for (const media of [stream, source]) media?.getTracks().forEach((track) => track.stop());
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0;
  }
}

/**
 * resizeVideo with a file size to aim for (`targetBytes`, 0 for none). If the first export is over,
 * it goes again once at a lower bitrate and keeps the smaller one. The result's `over` is true
 * when even that one missed.
 */
export async function fitVideo(file, { onRetry, ...options } = {}, encode = resizeVideo) {
  const target = options.targetBytes ?? 0;
  const first = await encode(file, options);
  if (!target || first.blob.size <= target) return first;
  onRetry?.(first.blob.size);
  let best = first;
  try {
    const second = await encode(file, { ...options, squeeze: target / first.blob.size * 0.9 });
    if (second.blob.size < first.blob.size) best = second;
  } catch (error) {
    // The first export is still good, unless it was stopped.
    if (!(error instanceof ConvertError)) throw error;
  }
  return { ...best, over: best.blob.size > target };
}
