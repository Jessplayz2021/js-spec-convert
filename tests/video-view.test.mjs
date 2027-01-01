import test from 'node:test';
import assert from 'node:assert/strict';
import { estimatedBytes, fitHint, videoSizes, videoTime } from '../public/video-view.js';
import { AUDIO_BITRATE, RESOLUTIONS, videoBitrate } from '../public/convert/video.js';

test('available choices never upscale or require an oversized canvas', () => {
  assert.deepEqual([...videoSizes(3840, 2160).keys()], RESOLUTIONS);
  assert.deepEqual([...videoSizes(540, 960).keys()], ['original', '480', '360']);
  assert.deepEqual([...videoSizes(320, 240).keys()], ['original']);
  assert.deepEqual([...videoSizes(7680, 4320).keys()], RESOLUTIONS.slice(1));
  assert.equal(videoSizes(0, 0).size, 0);
});

test('short and long video times and missing duration metadata', () => {
  assert.equal(videoTime(0.5), 'Under 1s');
  assert.equal(videoTime(61.7), '01:01');
  assert.equal(videoTime(3601), '1:00:01');
  for (const n of [NaN, 0, Infinity]) assert.equal(videoTime(n), 'Duration unknown');
});

test('estimates include the optional audio track and skip unknown durations', () => {
  const size = { width: 1920, height: 1080 };
  const silent = estimatedBytes(size, 10, 'balanced', false);
  assert.equal(silent, videoBitrate(1920, 1080, 'balanced') * 10 / 8);
  assert.equal(estimatedBytes(size, 10, 'balanced', true), silent + AUDIO_BITRATE * 10 / 8);
  assert.ok(estimatedBytes(size, 10, 'small', false) < silent);
  assert.ok(estimatedBytes(size, 10, 'high', false) > silent);
  for (const n of [NaN, 0, Infinity]) assert.equal(estimatedBytes(size, n, 'balanced', true), null);
});

test('fitHint warns about a tight or impossible file size', () => {
  const size = { width: 1920, height: 1080 };
  const at = (targetBytes, seconds = 60) => fitHint(size, seconds, { quality: 'balanced', audio: true, targetBytes });
  assert.deepEqual(at(0), { text: '', warning: false });
  assert.equal(at(50_000_000).warning, false);
  assert.match(at(5_000_000).text, /^Tight fit/);
  assert.match(at(5_000_000, 7200).text, /too long/);
});
