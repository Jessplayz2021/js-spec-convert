// Video export with in-memory browser stand-ins. No native codecs are needed to run these tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ConvertError } from '../public/convert/core.js';
import {
  AUDIO_BITRATE, MAX_VIDEO_BYTES, QUALITY, RESOLUTIONS, resizeVideo, videoBitrate, videoDimensions, videoFormats,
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
