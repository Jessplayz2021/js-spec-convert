// JS SPEC // CONVERT - runs the archive view's jobs (archive-view.js) off the page's thread, so
// opening or unpacking a big archive never freezes the page. The page sends { id, job } (files
// as File objects, read here); this answers { id, progress } after each file, then { id, result }
// or { id, error, plain }. It reads only what it's sent and talks to nothing else.

import { archiveJob, plainMessage } from './archive-view.js';

// A result's bytes are handed over rather than copied, when they're a whole buffer of their own.
const transferable = (bytes) => (bytes && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? [bytes.buffer] : []);

self.addEventListener('message', async (event) => {
  const { id, job } = event.data ?? {};
  try {
    const result = await archiveJob(job, (progress) => self.postMessage({ id, progress }));
    self.postMessage({ id, result }, transferable(result.bytes));
  } catch (err) {
    if (err?.name !== 'ConvertError') console.error(err);
    self.postMessage({ id, error: plainMessage(err, job?.op === 'pack' ? 'making the zip' : 'opening this archive'), plain: err?.name === 'ConvertError' });
  }
});
