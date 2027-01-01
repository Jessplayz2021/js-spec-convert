import test from 'node:test';
import assert from 'node:assert/strict';
import { ConvertError } from '../public/convert/core.js';
import { MAX_VIDEO_BYTES } from '../public/convert/video.js';
import { exportBatch, MAX_BATCH } from '../public/video-view.js';
import { fastEncoder, webmWriter } from '../public/convert/fast-webm.js';
import { MAX_ARCHIVE_BYTES, archiveJob } from '../public/archive-view.js';

test('archive jobs check their own cap before reading, without expanding ordinary conversions', async () => {
  assert.equal(MAX_ARCHIVE_BYTES, 512 * 1024 * 1024);
  const source = { size: MAX_ARCHIVE_BYTES + 1, arrayBuffer: () => assert.fail('read oversized input') };
  for (const op of ['list', 'extract', 'folder']) {
    await assert.rejects(archiveJob({ op, source }), /512 MB/);
  }
});

test('batch uses one encoder, applies settings, isolates errors and budgets all downloads together', async () => {
  const options = { resolution: '720', quality: 'small', format: 'webm', audio: false, fast: true };
  const results = [], progress = [];
  let busy = false;
  const count = await exportBatch(['one', 'bad', 'two'], options, {
    onRow(index, state, result) { results[index] = result?.name ?? state; },
    onProgress(n) { progress.push(n); },
  }, async (id, { maxBytes, signal, onProgress, onRetry, ...settings }) => {
    assert.equal(busy, false);
    busy = true;
    assert.deepEqual(settings, options);
    assert.equal(maxBytes, MAX_VIDEO_BYTES - (id === 'one' ? 0 : 123));
    await Promise.resolve();
    assert.equal(typeof onRetry, 'function');
    onProgress(0.5);
    busy = false;
    if (id === 'bad') throw new ConvertError('bad file');
    return { blob: { size: 123 }, name: 'clip.webm' };
  });
  assert.equal(count, 2);
  assert.deepEqual(results, ['01-clip.webm', 'bad file', '03-clip.webm']);
  assert.equal(progress.at(-1), 1);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
});

test('batch cancellation keeps finished downloads, stops later work and refuses excess selections', async () => {
  const cancel = new AbortController();
  const seen = [];
  const n = await exportBatch([1, 2, 3], {}, { signal: cancel.signal }, async (id) => {
    seen.push(id);
    if (id === 2) cancel.abort();
    return { name: 'ready.mp4', blob: new Blob(['one']) };
  });
  assert.equal(n, 1);
  assert.deepEqual(seen, [1, 2]);
  await assert.rejects(exportBatch(Array(MAX_BATCH + 1).fill('x')), /20 videos/);
  await assert.rejects(exportBatch([]), /20 videos/);
  const total = await exportBatch([1, 2], {}, {}, async () => ({ name: 'clip', blob: { size: MAX_VIDEO_BYTES } }));
  assert.equal(total, 1);
});

const chunk = (timestamp, type = 'key') => ({
  timestamp, type, byteLength: 3, copyTo(output) { output.set([1, 2, 3]); },
});

test('silent WebM checks timing, keyframes and output limits and writes VP8 metadata', async () => {
  const mux = webmWriter(640, 360, 4096);
  assert.throws(() => mux.finish(2), /duration/);
  assert.throws(() => mux.add(chunk(0, 'delta')), /timing/);
  mux.add(chunk(0));
  mux.add(chunk(500000, 'delta'));
  assert.throws(() => mux.add(chunk(300000)), /timing/);
  assert.throws(() => mux.add(chunk(35000000, 'delta')), /keep up/);
  mux.add(chunk(2000000));
  const blob = mux.finish(2.1);
  assert.equal(blob.type, 'video/webm');
  assert.deepEqual([...new Uint8Array(await blob.slice(0, 4).arrayBuffer())], [26, 69, 223, 163]);
  assert.match(await blob.text(), /V_VP8/);
  assert.throws(() => webmWriter(640, 360, 20).add(chunk(0)), /full/);
});

test('fast encoder decodes at double speed but writes original media timestamps and closes frames', async () => {
  const times = [], frames = [];
  const video = {};
  class VideoEncoder {
    constructor({ output }) { this.output = output; }
    configure(opts) { assert.equal(opts.codec, 'vp8'); }
    encode(frame, { keyFrame }) {
      times.push(frame.timestamp);
      this.output(chunk(frame.timestamp, keyFrame ? 'key' : 'delta'));
    }
    async flush() {}
    close() { this.state = 'closed'; }
  }
  class VideoFrame {
    constructor(_, { timestamp }) { this.timestamp = timestamp; frames.push(this); }
    close() { this.closed = true; }
  }
  const fast = fastEncoder({
    env: { VideoEncoder, VideoFrame }, video, canvas: { width: 640, height: 360 },
    context: { drawImage() {} }, bitrate: 200000, limit: 10000, reject: assert.fail,
  });
  fast.configure();
  assert.equal(video.playbackRate, 2);
  for (const sec of [0, 0.01, 0.1, 2.25]) fast.draw(sec);
  video.duration = 2.5;
  assert.equal((await fast.finish()).type, 'video/webm');
  fast.close();
  assert.deepEqual(times, [0, 100000, 2250000]);
  assert.ok(frames.every((frame) => frame.closed));
});
