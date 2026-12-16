// JS SPEC // CONVERT - preview and export a local video without reading the whole File into memory.
import { ConvertError, formatBytes } from './convert/core.js';
import {
  AUDIO_BITRATE, MAX_VIDEO_BYTES, QUALITY, RESOLUTIONS, resizeVideo, videoBitrate, videoDimensions, videoFormats,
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
export function estimatedBytes({ width, height }, duration, quality, audio) {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  return Math.ceil((videoBitrate(width, height, quality) + (audio ? AUDIO_BITRATE : 0)) * duration / 8);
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
    };
  }

  function updateSize() {
    const opts = settings();
    const size = sizes.get(opts.resolution);
    const bytes = size && estimatedBytes(size, preview.duration, opts.quality, opts.audio);
    $('size').textContent = size
      ? sizeLabel(size) + (bytes ? ' · about ' + formatBytes(bytes) : '')
      : 'Choose your settings';
    const over = bytes > MAX_VIDEO_BYTES;
    $('limit').classList.toggle('warning', over);
    $('limit').textContent = over
      ? `This may exceed the ${formatBytes(MAX_VIDEO_BYTES)} export limit. Try a smaller size or lower quality.`
      : `Exports in real time, up to 30 fps and ${formatBytes(MAX_VIDEO_BYTES)}. Keep this window visible.`;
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

  function clearResult() {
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

  function open(file) {
    if (!file) return;
    if (job) {
      $('status').textContent = 'Stop the current export before choosing another video.';
      return;
    }
    clear();
    if (!file.size) {
      message('file-error', 'That file is empty. Choose another video.');
      return;
    }
    source = file;
    $('name').textContent = $('name').title = file.name;
    $('meta').textContent = `${formatBytes(file.size)} · Reading video…`;
    sourceURL = URL.createObjectURL(file);
    preview.src = sourceURL;
    render();
  }

  function invalidSource() {
    if (!source || job) return;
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
    const initial = sizes.has('1080') ? '1080' : sizes.keys().next().value;
    for (const input of resolution) {
      input.disabled = !sizes.has(input.value);
      input.checked = input.value === initial;
    }
    render();
  });

  function progress(fraction) {
    if (fraction === 0 && !Number.isFinite(preview.duration)) {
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
      const result = await resizeVideo(source, { ...settings(), signal: job.signal, onProgress: progress });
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
    open(event.target.files[0]);
    event.target.value = '';
  });
  $('change').addEventListener('click', choose);
  $('clear').addEventListener('click', () => {
    clear();
    $('input').focus();
  });
  $('options').addEventListener('change', () => {
    updateSize();
    if (resultURL) $('status').textContent = 'Settings changed. Download your previous export below or export again.';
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
