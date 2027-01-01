// Video export with in-memory browser stand-ins. No native codecs are needed to run these tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ConvertError } from '../public/convert/core.js';
import {
  AUDIO_BITRATE, MAX_VIDEO_BYTES, QUALITY, RESOLUTIONS, VIDEO_LIMITS, fitVideo, plannedRates, resizeVideo, videoBitrate, videoDimensions, videoFormats,
} from '../public/convert/video.js';

test('4K to each preset, in either orientation, preserving shape and even encoder dimensions', () => {
  const expected = [[3840, 2160], [3840, 2160], [2560, 1440], [1920, 1080], [1280, 720], [854, 480], [640, 360]];
  assert.deepEqual(RESOLUTIONS, ['original', '2160', '1440', '1080', '720', '480', '360']);
  RESOLUTIONS.forEach((r, i) => {
    const [width, height] = expected[i];
    assert.deepEqual(videoDimensions(3840, 2160, r), { width, height });
    assert.deepEqual(videoDimensions(2160, 3840, r), { width: height, height: width });
  });
  assert.deepEqual(videoDimensions(2560, 1080, '720'), { width: 1706, height: 720 });
  assert.deepEqual(videoDimensions(321, 199, '1080'), { width: 320, height: 198 });
});

test('reject invalid input or unsafe canvas sizes, allowing a lower preset on the same clip', () => {
  for (const bad of [-1, 0, 1, NaN, Infinity, 123.5, '720']) {
    assert.throws(() => videoDimensions(bad, 720, 'original'), ConvertError);
  }
  assert.throws(() => videoDimensions(1920, 1080, 'garbage'), /resolution/);
  assert.throws(() => videoDimensions(7680, 4320, 'original'), /too large/);
  assert.throws(() => videoDimensions(9000, 360, 'original'), /too large/);
  assert.deepEqual(videoDimensions(7680, 4320, '2160'), { width: 3840, height: 2160 });
});

test('quality and resolution controls change the target bitrate independently', () => {
  const [small, balanced, high] = QUALITY.map((q) => videoBitrate(1920, 1080, q));
  assert.ok(0 < small && small < balanced && balanced < high);
  assert.ok(videoBitrate(1280, 720, 'high') < high);
  assert.throws(() => videoBitrate(1280, 720, 'auto'), /quality/);
});

function browser({ audio = true, supports = () => true, tick = () => {} } = {}) {
  const document = new EventTarget();
  const log = { stopped: new Set() };
  const track = (kind) => ({ kind, stop() { log.stopped.add(this); } });
  function stream(...tracks) {
    return {
      getTracks: () => tracks, getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
      addTrack(t) { tracks.push(t); },
    };
  }
  class Video {
    videoWidth = 3840;
    videoHeight = 2160;
    duration = 10;
    currentTime = 5;
    set src(url) { this.onloadeddata(); }
    captureStream() { return audio ? stream(track('video'), track('audio')) : stream(track('video')); }
    requestVideoFrameCallback() { return 3; }
    cancelVideoFrameCallback(id) { log.cancelled = id; }
    async play() {
      assert.notEqual(log.recorder.state, 'recording', 'skip playback startup time');
      this.onplaying();
      assert.equal(log.recorder.state, 'recording');
      assert.equal(this.onplaying, null, 'buffering cannot start a second recording');
      this.ontimeupdate();
      tick(log.recorder);
      this.ended = true;
      this.onended();
    }
    pause() { log.paused = true; }
    removeAttribute() {}
    load() {}
  }
  class Canvas {
    captureStream(rate) { log.rate = rate; return stream(track('video')); }
    getContext() { return { drawImage: (_, ...coords) => { log.drawn = coords; } }; }
  }
  class Recorder {
    static isTypeSupported = supports;
    constructor(s, options) {
      log.recorder = this;
      log.options = options;
      log.audio = s.getAudioTracks().length;
    }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable?.({ data: new Blob(['video']) });
      this.onstop?.();
    }
  }
  document.createElement = (tag) => tag === 'video' ? new Video() : new Canvas();
  const URL = { createObjectURL: () => 'blob:video', revokeObjectURL: (url) => { log.revoked = url; } };
  const env = { document, URL, HTMLCanvasElement: Canvas, HTMLVideoElement: Video, MediaRecorder: Recorder };
  return { env, log };
}

const file = new File(['input'], 'my.clip.mov');

test('limit exports to supported encoders and reject empty or cancelled inputs before decoding', async () => {
  const { env } = browser({ supports: (mime) => mime.startsWith('video/webm') });
  assert.deepEqual(videoFormats(env), ['webm']);
  assert.deepEqual(videoFormats({}), []);
  await assert.rejects(resizeVideo(file, { format: 'mp4' }, env), /available recording format/);
  await assert.rejects(resizeVideo(new Blob(), {}, env), /Choose a video/);
  await assert.rejects(resizeVideo(file, { signal: AbortSignal.abort() }, env), { name: 'AbortError' });
});

test('export uses the chosen size, bitrate and sound, then releases media tracks and the source', async () => {
  const { env, log } = browser();
  const progress = [];
  const result = await resizeVideo(file, { resolution: '1080', format: 'mp4', quality: 'high', onProgress: (n) => progress.push(n) }, env);
  assert.equal(result.name, 'my.clip-1080p.mp4');
  assert.equal(result.blob.type, 'video/mp4');
  assert.equal(result.hasAudio, true);
  assert.equal(result.duration, 10);
  assert.deepEqual(log.drawn, [0, 0, 1920, 1080]);
  assert.deepEqual(log.options, {
    mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', videoBitsPerSecond: videoBitrate(1920, 1080, 'high'),
    audioBitsPerSecond: AUDIO_BITRATE,
  });
  assert.equal(log.audio, 1);
  assert.equal(log.rate, 30);
  assert.deepEqual(progress, [0, 0.5, 1]);
  assert.equal(log.stopped.size, 3);
  assert.equal(log.cancelled, 3);
  assert.equal(log.revoked, 'blob:video');
});

test('video-only output when the user mutes or the source has no sound', async () => {
  for (const audio of [false, true]) {
    const { env, log } = browser({ audio: !audio });
    const input = new File(['input'], 'a'.repeat(150) + '.webm');
    const result = await resizeVideo(input, { audio, resolution: '720' }, env);
    assert.match(result.name, /-720p\.webm$/);
    assert.ok(result.name.length <= 120);
    assert.equal(result.hasAudio, false);
    assert.equal(log.audio, 0);
    assert.equal(log.options.mimeType, 'video/webm;codecs=vp8');
  }
});

test('cancelling and crossing the output cap both discard partial recordings and clean up', async () => {
  const controller = new AbortController();
  for (const [tick, options, error] of [
    [() => controller.abort(), { signal: controller.signal }, { name: 'AbortError' }],
    [(recorder) => recorder.ondataavailable({ data: { size: MAX_VIDEO_BYTES + 1 } }), {}, /exceeded/],
  ]) {
    const { env, log } = browser({ tick });
    await assert.rejects(resizeVideo(file, options, env), error);
    assert.equal(log.stopped.size, 3);
    assert.equal(log.paused, true);
    assert.equal(log.revoked, 'blob:video');
  }
});

test('a file size limit becomes a bitrate, and never raises the chosen quality', () => {
  const size = { width: 1920, height: 1080 };
  const wanted = videoBitrate(1920, 1080, 'balanced');
  assert.deepEqual(plannedRates(size, 60, { quality: 'balanced' }), { video: wanted, audio: AUDIO_BITRATE });
  for (const targetBytes of VIDEO_LIMITS.slice(1)) {
    const r = plannedRates(size, 60, { quality: 'balanced', targetBytes });
    assert.ok(r.video <= wanted);
    assert.ok((r.video + r.audio) * 60 / 8 < targetBytes, `${targetBytes}`);
  }
  assert.equal(plannedRates(size, 60, { quality: 'balanced', targetBytes: 250_000_000 }).video, wanted);
  assert.equal(plannedRates(size, 60, { quality: 'balanced', targetBytes: 10_000_000, audio: false }).audio, 0);
  const half = plannedRates(size, 60, { quality: 'balanced', targetBytes: 10_000_000, squeeze: 0.5 });
  assert.ok(half.video < plannedRates(size, 60, { quality: 'balanced', targetBytes: 10_000_000 }).video);
  assert.throws(() => plannedRates(size, 7200, { quality: 'small', targetBytes: 5_000_000 }), /too long for that file size/);
  assert.throws(() => plannedRates(size, Infinity, { quality: 'small', targetBytes: 5_000_000 }), /how long it is/);
});

test('the recorder gets the planned bitrates', async () => {
  const { env, log } = browser();
  await resizeVideo(file, { targetBytes: 5_000_000, quality: 'high' }, env);
  const rates = plannedRates({ width: 1920, height: 1080 }, 10, { quality: 'high', targetBytes: 5_000_000 });
  assert.equal(log.options.videoBitsPerSecond, rates.video);
  assert.equal(log.options.audioBitsPerSecond, rates.audio);
});

test('fitVideo goes again once when the export is over, and is honest when it still is', async () => {
  const encodeTo = (...sizes) => {
    const calls = [];
    const encode = async (_, options) => {
      calls.push(options);
      const size = sizes[calls.length - 1];
      if (size instanceof Error) throw size;
      return { blob: { size }, name: `try-${calls.length}` };
    };
    return { calls, encode };
  };
  let t = encodeTo(20);
  assert.equal((await fitVideo(file, {}, t.encode)).name, 'try-1', 'no limit, no retry');
  t = encodeTo(90);
  assert.equal((await fitVideo(file, { targetBytes: 100 }, t.encode)).name, 'try-1');
  const sizes = [];
  t = encodeTo(200, 95);
  let out = await fitVideo(file, { targetBytes: 100, onRetry: (n) => sizes.push(n) }, t.encode);
  assert.deepEqual([out.name, out.over, sizes], ['try-2', false, [200]]);
  assert.equal(t.calls[1].squeeze, 0.45);
  out = await fitVideo(file, { targetBytes: 100 }, encodeTo(200, 150).encode);
  assert.deepEqual([out.name, out.over], ['try-2', true]);
  out = await fitVideo(file, { targetBytes: 100 }, encodeTo(200, 250).encode);
  assert.deepEqual([out.name, out.over], ['try-1', true], 'keeps the smaller one');
  out = await fitVideo(file, { targetBytes: 100 }, encodeTo(200, new ConvertError('no')).encode);
  assert.deepEqual([out.name, out.over], ['try-1', true]);
  await assert.rejects(fitVideo(file, { targetBytes: 100 }, encodeTo(200, new DOMException('x', 'AbortError')).encode), { name: 'AbortError' });
});
