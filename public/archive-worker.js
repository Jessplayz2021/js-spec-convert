// JS SPEC // CONVERT - runs the archive view's jobs (archive-view.js) off the page's thread, so
// opening or unpacking a big archive never freezes the page. The page sends { id, job } (files
// as File objects, read here); this answers { id, progress } after each file, then { id, result }
// or { id, error, plain }. A folder job writes only to a new subfolder of the supplied handle.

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
    const action = job?.op === 'pack' ? 'making the zip' : job?.op === 'folder' ? 'extracting to the folder' : 'opening this archive';
    self.postMessage({ id, error: plainMessage(err, action), plain: err?.name === 'ConvertError' });
  }
});
