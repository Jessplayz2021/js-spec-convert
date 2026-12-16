// Replaces the PWA installer in the portable build only.
export async function initPwa({ onArchive }) {
  let session;
  const connect = () => { session ??= new EventSource('/desktop/session'); };
  connect();
  window.addEventListener('pagehide', () => { session?.close(); session = null; });
  window.addEventListener('pageshow', connect);

  if (!location.hash.startsWith('#open=')) return;
  // The launcher puts a single-use key in the fragment, never a file path.
  const key = location.hash.slice(6);
  history.replaceState(null, '', '/');
  try {
    const response = await fetch('/desktop/archive', {
      headers: { Authorization: 'Bearer ' + key },
      mode: 'same-origin', cache: 'no-store', redirect: 'error',
    });
    if (!response.ok) throw new Error();
    const name = decodeURIComponent(response.headers.get('X-Archive-Name'));
    await onArchive(new File([await response.blob()], name));
  } catch {
    window.alert('Could not open that archive. Drop the ZIP or RAR into Convert to try again.');
  }
}
