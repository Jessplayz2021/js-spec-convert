// A narrow WebM writer for silent VP8. Use the source clock for every block, never
// the wall clock: decoding at double speed must not speed up the exported movie.
import { ConvertError } from './core.js';

const bytes = (...values) => Uint8Array.from(values);
const text = (value) => new TextEncoder().encode(value);
function integer(n, size = 1) {
  if (!Number.isSafeInteger(n) || n < 0) throw new ConvertError('Invalid video timestamp.');
  while (n >= 256 ** size) size++;
  return Uint8Array.from({ length: size }, (_, i) => Math.floor(n / 256 ** (size - i - 1)));
}
function element(id, ...parts) {
  const count = parts.reduce((n, value) => n + (value.byteLength ?? value.size), 0);
  // EBML variable-length size, with the all-ones payload reserved for "unknown".
  let width = 1;
  while (count >= 128 ** width - 1) width++;
  const size = integer(count, width);
  size[0] |= 128 >> (width - 1);
  return new Blob([integer(id), size, ...parts]);
}
const field = (id, n) => element(id, integer(n));

export function webmWriter(width, height, limit) {
  const clusters = [];
  let blocks = [];
  let start = 0;
  let last = -1;
  let used = 0;
  function flush() {
    if (blocks.length) clusters.push(element(0x1f43b675, field(0xe7, start), ...blocks));
    blocks = [];
  }
  function add(chunk) {
    const time = Math.round(chunk.timestamp / 1000);
    const key = chunk.type === 'key';
    if (time <= last || (last < 0 && (!key || time !== 0))) {
      throw new ConvertError('Video timing changed. Try a standard export.');
    }
    if (key) {
      flush();
      start = time;
    }
    const offset = time - start;
    if (offset > 32767) throw new ConvertError('Could not keep up. Try a standard export.');
    // Bound both payload and bookkeeping, even for a long stream of tiny frames.
    used += chunk.byteLength + 32;
    if (used > limit || clusters.length > 10000) throw new ConvertError('Fast export is full. Try a shorter clip.');
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    blocks.push(element(0xa3, bytes(0x81, offset >> 8, offset, key ? 0x80 : 0), data));
    last = time;
  }
  function finish(seconds) {
    if (last < 0 || !Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 < last) {
      throw new ConvertError('Could not read the video duration. Try a standard export.');
    }
    flush();
    const duration = new ArrayBuffer(8);
    new DataView(duration).setFloat64(0, seconds * 1000);
    const header = element(0x1a45dfa3, field(0x4286, 1), field(0x42f7, 1), field(0x42f2, 4),
      field(0x42f3, 8), element(0x4282, text('webm')), field(0x4287, 2), field(0x4285, 2));
    const info = element(0x1549a966, field(0x2ad7b1, 1000000), element(0x4489, duration),
      element(0x4d80, text('JS SPEC')), element(0x5741, text('CONVERT')));
    const track = element(0xae, field(0xd7, 1), field(0x73c5, 1), field(0x83, 1),
      element(0x86, text('V_VP8')), element(0xe0, field(0xb0, width), field(0xba, height)));
    const body = element(0x18538067, info, element(0x1654ae6b, track), ...clusters);
    if (body.size + header.size > limit) throw new ConvertError('Fast export is full. Try a shorter clip.');
    return new Blob([header, body], { type: 'video/webm' });
  }
  return { add, finish };
}

export function canAccelerate(env) {
  return typeof env.VideoEncoder === 'function' && typeof env.VideoFrame === 'function';
}

// Draw only frames actually presented by the decoder. Limit queued frames to avoid
// accumulating full-size bitmaps when a software encoder cannot keep up.
export function fastEncoder({ env, video, canvas, context, bitrate, limit, reject }) {
  const { width, height } = canvas;
  const muxer = webmWriter(width, height, limit);
  const fail = () => reject(new ConvertError('Fast VP8 export is unavailable. Turn off Fast export and try again.'));
  const encoder = new env.VideoEncoder({
    output(chunk) {
      try { muxer.add(chunk); } catch (error) { reject(error); }
    },
    error: fail,
  });
  let last = -1;
  let lastKey = -1;
  function draw(seconds) {
    const timestamp = Math.round(seconds * 1000000);
    if ((last >= 0 && timestamp - last < 33000) || encoder.encodeQueueSize >= 4) return;
    context.drawImage(video, 0, 0, width, height);
    const frame = new env.VideoFrame(canvas, { timestamp });
    const keyFrame = lastKey < 0 || timestamp - lastKey >= 2000000;
    try {
      encoder.encode(frame, { keyFrame });
      last = timestamp;
      if (keyFrame) lastKey = timestamp;
    } finally {
      frame.close();
    }
  }
  return {
    configure() {
      encoder.configure({ codec: 'vp8', width, height, bitrate, framerate: 30, latencyMode: 'realtime' });
      video.playbackRate = 2;
    },
    draw,
    async finish() {
      await encoder.flush();
      return muxer.finish(Number.isFinite(video.duration) ? video.duration : video.currentTime);
    },
    close() { if (encoder.state !== 'closed') encoder.close(); },
  };
}
