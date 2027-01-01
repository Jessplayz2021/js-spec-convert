// JS SPEC // CONVERT - preview and export a local video without reading the whole File into memory.
import { canAccelerate } from './convert/fast-webm.js';
import { ConvertError, formatBytes } from './convert/core.js';
import {
  MAX_VIDEO_BYTES, QUALITY, RESOLUTIONS, VIDEO_LIMITS, fitVideo, plannedRates, videoDimensions, videoFormats,
} from './convert/video.js';

const qualityLabel = { small: 'Smaller file', balanced: 'Balanced', high: 'High' };
const formatLabel = { webm: 'WebM', mp4: 'MP4' };
const sizeLabel = ({ width, height }) => `${width} × ${height}`;

/** Leave unavailable presets visible, including sizes beyond the canvas limit on very large inputs. */
export function videoSizes(width, height) {
  const sizes = new Map();
  for (const resolution of RESOLUTIONS) {
    if (resolution !== 'original' && Number(resolution) > Math.min(width, height)) continue;
    try {
      sizes.set(resolution, videoDimensions(width, height, resolution));
    } catch (error) {
      if (!(error instanceof ConvertError)) throw error;
    }
  }
  return sizes;
}

export function videoTime(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'Duration unknown';
  if (seconds < 1) return 'Under 1s';
  const pad = (n) => String(Math.floor(n)).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  return `${hours ? hours + ':' : ''}${pad(seconds / 60 % 60)}:${pad(seconds % 60)}`;
}

/** An estimate from the target rate. The browser controls actual compression. */
export function estimatedBytes(size, duration, quality, audio, targetBytes = 0) {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const rates = plannedRates(size, duration, { quality, audio, targetBytes });
  return Math.ceil((rates.video + rates.audio) * duration / 8);
}

/** What to say about a file size limit: { text, warning }. */
export function fitHint(size, duration, { quality, audio, targetBytes }) {
  const plain = { text: 'If the first export comes out too big, it goes again once at a lower quality.', warning: false };
  if (!targetBytes) return { text: '', warning: false };
  if (!size) return plain;
  let rates;
  try {
    rates = plannedRates(size, duration, { quality, audio, targetBytes });
  } catch (error) {
    if (!(error instanceof ConvertError)) throw error;
    return { text: error.message, warning: true };
  }
  const tight = rates.video < 0.6 * Math.max(160_000, size.width * size.height);
  return tight ? { text: 'Tight fit for this resolution, so it may look blocky. A lower one should look cleaner.', warning: true } : plain;
}

// Native radios give keyboard navigation as well as a visible selection.
function choices(group, values, labelFor, initial) {
  return values.map((value) => {
    const input = document.createElement('input');
    const label = document.createElement('label');
    const text = document.createElement('span');
    input.type = 'radio';
    input.name = group.id;
    input.className = 'sr-only';
    input.value = value;
    input.checked = value === initial;
    text.textContent = labelFor(value);
    label.append(input, text);
    group.append(label);
    return input;
  });
}

export const MAX_BATCH = 20;

// Process sequentially so only one decoder and one encoder run at a time.
// Progress and successful downloads survive bad inputs or a cancelled tail.
export async function exportBatch(files, options, { signal, onRow, onProgress } = {}, encode = fitVideo) {
  if (!files.length || files.length > MAX_BATCH) throw new ConvertError(`Choose 1–${MAX_BATCH} videos.`);
  let remaining = MAX_VIDEO_BYTES;
  let completed = 0;
  for (const [index, file] of files.entries()) {
    if (signal?.aborted) break;
    onRow?.(index, 'Exporting');
    try {
      if (!remaining) throw new ConvertError('Export limit reached. Try a smaller batch.');
      const result = await encode(file, {
        ...options, maxBytes: remaining, signal,
        onProgress: (fraction) => onProgress?.((index + fraction) / files.length, index),
        onRetry: () => onRow?.(index, 'Going again, smaller'),
      });
      if (signal?.aborted) break;
      if (result.blob.size > remaining) throw new ConvertError('Export limit reached. Try a smaller batch.');
      remaining -= result.blob.size;
      // Stable unique names even for identically named clips in different folders.
      const name = String(index + 1).padStart(2, '0') + '-' + result.name;
      onRow?.(index, 'Ready', { ...result, name });
      completed++;
    } catch (error) {
      if (signal?.aborted || error.name === 'AbortError') break;
      onRow?.(index, error instanceof ConvertError ? error.message : 'Could not export this video.');
    }
    onProgress?.((index + 1) / files.length, index);
  }
  return completed;
}

/** The app also routes its main file chooser and window-wide drops here. */
export function initVideo() {
  const $ = (id) => document.getElementById('video-' + id);
  const preview = $('preview');
  const formats = videoFormats();
  const resolution = choices($('resolution'), RESOLUTIONS, (r) => {
    if (r === 'original') return 'Original';
    return r === '2160' ? '4K' : r + 'p';
  }, '1080');
  const quality = choices($('quality'), QUALITY, (q) => qualityLabel[q], 'balanced');
  for (const format of formats) $('format').add(new Option(formatLabel[format], format));
  for (const limit of VIDEO_LIMITS) $('fit').add(new Option(limit ? `Under ${limit / 1_000_000} MB` : 'Any size', String(limit)));

  let sources = [];
  let previewIndex = 0;
  const outputURLs = [];
  const rows = [];
  let source = null;
  let sourceURL = null;
  let resultURL = null;
  let sizes = new Map();
  let job = null;

  function message(id, text) {
    $(id).textContent = text;
    $(id).hidden = !text;
  }

  function settings() {
    return {
      resolution: resolution.find((r) => r.checked).value,
      quality: quality.find((q) => q.checked).value,
      format: $('format').value,
      audio: $('audio').checked,
      fast: $('fast').checked,
      targetBytes: Number($('fit').value),
    };
  }

  function updateSize() {
    $('fast-mode').hidden = !canAccelerate(globalThis);
    $('fast').disabled = $('fast-mode').hidden || $('audio').checked || $('format').value !== 'webm';
    if ($('fast').disabled) $('fast').checked = false;
    const opts = settings();
    const batch = sources.length > 1;
    $('sizing').textContent = batch
      ? 'One preset for all clips. Smaller videos keep their original size. The estimate is for the preview only.'
      : 'Keeps the shape of your video. Larger resolutions are disabled.';
    $('action').textContent = batch ? `Export ${sources.length} videos` : 'Export video';
    const size = sizes.get(opts.resolution) ?? (batch ? sizes.get('original') : null);
    const hint = fitHint(size, preview.duration, opts);
    message('fit-hint', hint.text);
    $('fit-hint').classList.toggle('warning', hint.warning);
    let bytes = null;
    try {
      bytes = size && estimatedBytes(size, preview.duration, opts.quality, opts.audio, opts.targetBytes);
    } catch (error) {
      if (!(error instanceof ConvertError)) throw error; // the hint has said why
    }
    $('size').textContent = size
      ? sizeLabel(size) + (bytes ? ' · about ' + formatBytes(bytes) : '')
      : 'Choose your settings';
    const over = bytes > MAX_VIDEO_BYTES;
    $('limit').classList.toggle('warning', over);
    $('limit').textContent = over
      ? `This may exceed the ${formatBytes(MAX_VIDEO_BYTES)} export limit. Try a smaller size or lower quality.`
      : `${opts.fast ? 'Fast mode' : 'Real time'} · up to 30 fps · ${formatBytes(MAX_VIDEO_BYTES)} ${batch ? 'for the whole batch' : 'per export'}. Keep this window visible.`;
  }

  function render() {
    const busy = !!job;
    $('source').dataset.state = sizes.size ? 'done' : 'active';
    $('output').dataset.state = sizes.size ? 'active' : 'locked';
    $('options').disabled = $('start').disabled = busy || !sizes.size || !formats.length;
    $('input').disabled = $('clear').disabled = $('change').disabled = busy;
    $('start').hidden = busy;
    $('progress').hidden = !busy;
    $('file').hidden = $('file-actions').hidden = !source;
    $('drop').hidden = !!source;
    preview.controls = !busy;
    updateSize();
  }

  function rowStatus(index, status, result) {
    const row = rows[index];
    row.state.textContent = status;
    if (result) {
      const url = URL.createObjectURL(result.blob);
      outputURLs.push(url);
      row.link.href = url;
      row.link.download = result.name;
      row.link.hidden = false;
      row.state.textContent = `${sizeLabel(result)} · ${formatBytes(result.blob.size)} · ${result.hasAudio ? 'With sound' : 'No sound'}${result.over ? ' · Over your limit' : ''}`;
    }
  }

  function clearResult() {
    for (const url of outputURLs) URL.revokeObjectURL(url);
    outputURLs.length = 0;
    for (const row of rows) {
      row.state.textContent = 'Waiting';
      row.link.hidden = true;
      row.link.removeAttribute('href');
    }
    if (resultURL) URL.revokeObjectURL(resultURL);
    resultURL = null;
    $('download').removeAttribute('href');
    $('result').hidden = true;
    $('status').textContent = '';
    message('error', formats.length ? '' : 'Video export is unavailable here. Try a recent version of Edge or Chrome.');
  }

  function clear() {
    if (job) return;
    source = null;
    sources = [];
    previewIndex = 0;
    rows.length = 0;
    $('batch').replaceChildren();
    $('batch').hidden = true;
    sizes.clear();
    preview.pause();
    preview.removeAttribute('src');
    preview.load();
    if (sourceURL) URL.revokeObjectURL(sourceURL);
    sourceURL = null;
    clearResult();
    message('file-error', '');
    render();
  }

  function open(files) {
    if (!files.length) return;
    if (job) {
      $('status').textContent = 'Stop the current export before choosing another video.';
      return;
    }
    if (files.length > MAX_BATCH) {
      message('file-error', `Choose up to ${MAX_BATCH} videos at a time.`);
      return;
    }
    clear();
    sources = [...files];
    if (sources.length > 1) {
      for (const file of sources) {
        const li = document.createElement('li');
        const title = document.createElement('strong');
        title.textContent = file.name;
        const state = document.createElement('span');
        state.textContent = 'Waiting';
        const link = document.createElement('a');
        link.textContent = 'Download';
        link.className = 'action-btn';
        link.setAttribute('aria-label', 'Download converted ' + file.name);
        link.hidden = true;
        rows.push({ state, link });
        li.append(title, state, link);
        $('batch').append(li);
      }
      $('batch').hidden = false;
    }
    showPreview();
  }

  function showPreview() {
    const file = sources[previewIndex];
    source = file;
    if (sourceURL) URL.revokeObjectURL(sourceURL);
    $('name').textContent = $('name').title = file.name;
    $('meta').textContent = `${formatBytes(file.size)} · Reading video…`;
    sourceURL = URL.createObjectURL(file);
    preview.src = sourceURL;
    render();
  }

  function invalidSource() {
    if (!source || job) return;
    if (previewIndex + 1 < sources.length) {
      rowStatus(previewIndex++, 'No preview available');
      showPreview();
      return;
    }
    clear();
    message('file-error', 'Could not read a video track. Try a video this browser can play, such as an MP4 or WebM.');
  }

  preview.addEventListener('error', () => {
    if (preview.error) invalidSource();
  });
  preview.addEventListener('loadedmetadata', () => {
    if (!source || preview.currentSrc !== sourceURL) return;
    const { videoWidth: width, videoHeight: height, duration } = preview;
    sizes = videoSizes(width, height);
    if (!sizes.size) return invalidSource();
    $('meta').textContent = `${width} × ${height} · ${videoTime(duration)} · ${formatBytes(source.size)}`;
    const initial = sizes.has('1080') || sources.length > 1 ? '1080' : sizes.keys().next().value;
    for (const input of resolution) {
      input.disabled = sources.length === 1 && !sizes.has(input.value);
      input.checked = input.value === initial;
    }
    render();
  });

  function progress(fraction) {
    if (sources.length === 1 && fraction === 0 && !Number.isFinite(preview.duration)) {
      $('meter').removeAttribute('value');
      $('percent').textContent = '';
      return;
    }
    $('meter').value = fraction;
    $('percent').textContent = Math.floor(fraction * 100) + '%';
  }

  async function start() {
    if (job || !sizes.size || !formats.length) return;
    preview.pause();
    clearResult();
    job = new AbortController();
    progress(0);
    $('stop').disabled = false;
    $('status').textContent = 'Exporting video. Keep this window visible.';
    render();
    $('stop').focus();
    try {
      if (sources.length > 1) {
        const completed = await exportBatch(sources, settings(), {
          signal: job.signal, onRow: rowStatus, onProgress(fraction, index) {
            progress(fraction);
            $('status').textContent = `Exporting ${index + 1} of ${sources.length} · ${sources[index].name}`;
          },
        });
        if (job.signal.aborted) {
          for (const row of rows) {
            if (['Waiting', 'Exporting', 'Going again, smaller'].includes(row.state.textContent)) row.state.textContent = 'Stopped';
          }
        }
        $('status').textContent = `${job.signal.aborted ? 'Stopped. ' : ''}${completed} of ${sources.length} ready. See the queue for each file.`;
        return;
      }
      const wanted = settings();
      const result = await fitVideo(source, {
        ...wanted, signal: job.signal, onProgress: progress,
        onRetry: (bytes) => { $('status').textContent = `That came out at ${formatBytes(bytes)}. Going again at a lower quality.`; },
      });
      resultURL = URL.createObjectURL(result.blob);
      $('download').href = resultURL;
      $('download').download = result.name;
      $('result-name').textContent = $('result-name').title = result.name;
      const sound = result.hasAudio ? 'With sound' : 'No sound';
      $('result-meta').textContent = `${sizeLabel(result)} · ${formatBytes(result.blob.size)} · ${sound}`;
      $('result').hidden = false;
      $('status').textContent = $('audio').checked && !result.hasAudio
        ? 'Video ready. No playable audio track was found.'
        : 'Video ready to download.';
      if (result.over) message('error', `This is still over ${wanted.targetBytes / 1_000_000} MB after two tries. Try a lower resolution.`);
    } catch (error) {
      if (error.name === 'AbortError') $('status').textContent = 'Export stopped.';
      else {
        $('status').textContent = '';
        message('error', error instanceof ConvertError ? error.message : 'Could not export this video. Try a different setting.');
      }
    } finally {
      const focus = document.activeElement === $('stop') || document.activeElement === document.body;
      job = null;
      render();
      if (focus && !$('panel').hidden) $(resultURL ? 'download' : 'start').focus();
    }
  }

  const choose = () => $('input').click();
  $('input').addEventListener('change', (event) => {
    open(event.target.files);
    event.target.value = '';
  });
  $('change').addEventListener('click', choose);
  $('clear').addEventListener('click', () => {
    clear();
    $('input').focus();
  });
  $('options').addEventListener('change', () => {
    updateSize();
    if (resultURL || outputURLs.length) $('status').textContent = 'Settings changed. Download your previous results or export again.';
  });
  $('start').addEventListener('click', start);
  $('stop').addEventListener('click', () => {
    $('stop').disabled = true;
    job?.abort();
  });
  clearResult();
  render();
  return { open, choose, clear, get busy() { return !!job; } };
}
