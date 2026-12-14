# JS SPEC // CONVERT

A file converter that runs in your browser: images, spreadsheets and data, text and documents, and War Thunder replays. **Files never leave your device**: they're read, converted and saved by the page itself, and never sent anywhere, not even to the PC CONVERT runs on.

Part of **JS Spec**, a family of small local apps by [Jessplayz2021](https://github.com/Jessplayz2021): [js-spec-idm#179](https://github.com/Jessplayz2021/js-spec-idm/issues/179).

**Being built in steps.** This version converts images, data, and text and documents; the rest arrive in the next pull requests, and the full README with the last one.

## Run it

You need [Node.js](https://nodejs.org/) **22 or newer**. Double-click **`START-CONVERT.bat`**, or `node server.mjs` and open http://127.0.0.1:4194 (`--demo` uses port 4204).

## Development

```text
npm test              # node:test
npm run icons         # redraw public/icons after changing tools/make-icons.mjs
```

## Licence

MIT. See [LICENSE](LICENSE).
