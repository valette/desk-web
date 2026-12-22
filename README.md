# desk-web

Pure JavaScript client library for the [DESK](https://github.com/valette/desk)
remote desktop server. It exposes the non-UI core as
promise-based ES modules so you can build web apps that talk to a desk server
directly.

- Promise-based API (no callback / `*Async` duality, no `promisify`).
- No browser globals created — import or `require` by name.
- Ships as both **ESM** (browser `<script type="module">`) and **CommonJS**
  (`require()`).
- Single runtime dependency: `socket.io-client`.
- License: BSD-3-Clause.

## Install

```bash
npm install desk-web
```

## Quick start

Connect to a running desk server, then execute actions and use the virtual
filesystem:

```js
import { Actions, FileSystem } from 'desk-web';

// connect to the desk server (same origin, or pass baseURL/username/password)
await Actions.connect();

// execute an RPC action
const res = await Actions.execute( { action : 'mkdirp', directory : 'data/demo' } );

// read / write files (paths are relative to the server root, exposed dirs)
await FileSystem.writeFile( 'data/demo/hello.txt', 'hello\n' );
const content = await FileSystem.readFile( 'data/demo/hello.txt' );
```

From CommonJS:

```js
const { Actions, FileSystem } = require( 'desk-web' );
```

## API

### `Actions`

Singleton RPC dispatcher over Socket.IO, in-process `desk-base`
(Electron/NW.js), or static recordings.

| Method | Description |
|--------|-------------|
| `connect(options)` | Connect to the server. `options` = `{ baseURL, username, password, accessKey, static }`. Returns a Promise. |
| `disconnect()` | Disconnect the socket or detach `desk-base` listeners. |
| `execute(params, options)` | Run an action. Returns an **augmented Promise** (see below). |
| `setEmitLog(value)` | Enable or disable backend `'log'` event emission. |
| `getSettings()` | Snapshot of the server settings / available actions. |
| `getAction(name)` | JSON snapshot of a single action definition. |
| `getEngine()` | `'node'`, `'electron'`, `'nw'`, `'static'`, or `false` when disconnected. |
| `getBaseURL()` | Resolved server base URL. |
| `getSocket()` | Underlying transport handle (varies by engine; see below). |
| `getAuthorization()` | Active `Authorization` header (`Basic` or `Bearer`), or `undefined`. |
| `isConnected()` | Whether the socket or in-process backend is connected. |
| `init()` | Resolves once settings/actions are ready. |
| `issueAccessKey(hoursOrOptions?)` | Issue a temporary access key (legacy single key or scoped multi-key options; see below). |
| `listAccessKeys()` | List scoped multi-keys and legacy key status (`{ keys, legacy }`). |
| `revokeAccessKey(keyId?)` | Revoke the legacy key, or a specific scoped key by `keyId`. |
| `getAccessKeyStatus()` | `{ status: 'active'|'inactive'|'expired', expiresAt, remainingMs }`. |
| `on/once/off(event, cb)` | Listen to `'connect'`, `'disconnect'`, `'log'`, `'actionEvent'`, `'action started'`, `'action finished'`, `'actions updated'`, `'changeReady'`. |

`Actions` extends a tiny internal `EventEmitter` (`on`, `once`, `off`, `emit`).

#### `execute()` and the augmented Promise

`execute(params, options)` returns a native `Promise` with extra members, giving
you kill support without callbacks. Streaming output is **launch-time only** —
pass a `listener` to receive `actionEvent` messages (stdout/stderr/outputDirectory):

```js
const run = Actions.execute(
  { action : 'sleep', time_in_seconds : 10 },
  { listener : msg => ... }   // msg = {handle,type,data}; stdout/stderr/outputDirectory
);

run.handle;              // action handle, available synchronously
await run.kill();        // send { manage:'kill', actionHandle:handle }

const res = await run;   // resolves with the response on success
```

- The promise **resolves** with the full response on success.
- It **rejects** on error or kill. The thrown `Error` carries `.response`,
  `.status` and `.killed` so nothing is lost.
- The server only streams when the request carries `stream: true`, so the
  `listener` must be supplied **at launch** — it cannot be attached to an
  already-running action.
- The server streams only for a **live** child process. When a result comes back
  **cached** (`status: 'CACHED'`) — or in static/recorded mode with no socket —
  no `actionEvent` is emitted; desk-web instead replays the persisted
  `action.log` / `action.err` files to the `listener` (an `outputDirectory`
  message, then the log lines as `stdout`/`stderr`).

#### Static / recorded mode

If you `connect({ static: true })` (or a `desk_startup_script` global is
present), `Actions` runs against `actions.json` and `cache/responses.json`
without a socket, replaying recorded responses.

#### Electron / NW.js mode

When `connect()` is called from a non-HTTP(S) page (e.g. `file://` or
`chrome-extension://`) without `baseURL` or a `homeURL` cookie and
`window.require('desk-base')` is available, `Actions` automatically runs
against the in-process `desk-base` backend:

- `getEngine()` returns `'electron'` or `'nw'` (detected via `window.nw`).
- `baseURL` is set to `'file://' + deskBase.getRootDir()`.
- Backend events (`'log'`, `'actionEvent'`, `'action started'`,
  `'action finished'`, `'actions updated'`) are forwarded on `Actions`.
- In Electron mode, `window.prompt` is wired to
  `ipcRenderer.sendSync('prompt', { title, val })`.

#### What `getSocket()` returns

`Actions.getSocket()` exposes the underlying transport handle, which differs
depending on the active engine:

| Engine (`getEngine()`) | Return value | Notes |
|------------------------|--------------|-------|
| `'node'` (DESK server) | `socket.io-client` `Socket` instance | Connected to the server's `socket.io` endpoint; supports Socket.IO-specific features such as namespaces (`.io.nsps`) and custom server events (e.g. `password`). |
| `'electron'` / `'nw'` (in-process desktop) | `desk-base` singleton (`EventEmitter`) | Exposes `execute()`, `getSettings()`, `getRootDir()`, `setEmitLog()`, etc. **Not** a Socket.IO `Socket` (`.io` and server-only socket events are absent). |
| `'static'` (recorded / offline) or `false` (disconnected) | `null` | No live transport handle is attached. |

For transport-agnostic code, prefer `Actions`'s own methods (`execute()`,
`setEmitLog()`, `getSettings()`, etc.) and events (`on`/`once`/`off`) rather
than calling `getSocket()` directly.

#### Temporary access keys

The server also accepts a short-lived access key in place of the
username/password pair. This lets you hand a *scoped, expiring* credential to
another client without sharing the account password. The key is returned **once**
at issue time — plaintext is not kept afterwards, and the server stores only its
SHA-256 hash (`tokenHash` in `password.json`).

```js
// owner / admin client (authenticated with username+password):
const { token, expiresAt } = await Actions.issueAccessKey( 2 ); // 2 hours

// another client, anywhere — access key is the only credential:
await Actions.connect( { baseURL, accessKey : token } );
await Actions.execute( { action : 'pwd', text : ' ' } );

// revoke at will (owner/admin client):
await Actions.revokeAccessKey();             // refuses the key for all future use (Bearer and ?token=)
const st = await Actions.getAccessKeyStatus(); // { status: 'inactive' }
```

Notes:

- `issueAccessKey(hours)` clamps to `1/60 … 720` hours server-side (default `2`).
- Expired or revoked keys are refused by the server (`401` on HTTP, socket
  handshake rejected) — no desk restart needed.
- The key can also be passed as a `?token=<key>` query parameter on any desk
  URL; it bootstraps the normal session cookie, which is useful from a plain
  browser tab that cannot send an `Authorization` header. When the request
  accepts HTML the server answers with a `302` to the **same URL without the
  `token` parameter**, so the key leaves the address bar, history and access
  logs immediately.
- Every response sets `Referrer-Policy: no-referrer`, so a `?token=` key never
  leaks through the `Referer` header. The auth cookie is marked `Secure` only
  when the client is actually on HTTPS (`X-Forwarded-Proto` is honoured behind
  a reverse proxy).
- Revoking invalidates the key for all future use, but browser sessions that
  already bootstrapped a `deskAuth` cookie from it keep working until that
  cookie expires — revoke promptly if a key may have been cached in a URL or
  history.

### `FileSystem`

Promise-based virtual filesystem. Reads use `fetch` over HTTP(S), and
`fs.promises.readFile` (with an `XMLHttpRequest` fallback) for `file://` URLs;
writes and directory operations go through the RPC engine.

| Method | Description |
|--------|-------------|
| `readFile(file, options)` | Read a file as text. |
| `readURL(url, options)` | Read an arbitrary URL as text. |
| `writeFile(file, content, options)` | Write a file (`options.binary` for binary). |
| `writeJSON(file, content)` | Write an object as JSON. |
| `writeCachedFile(name, content)` | Content-addressed cache write (SHA-1). |
| `mkdirp(dir)` | Create a directory (idempotent). |
| `exists(path)` | Test for existence. |
| `readDir(path)` | List a directory (array of `{ name, isDirectory, ... }`). |
| `traverse(directory, iterator, opts)` | Walk a tree (`opts.asynchronous`). |
| `executeScript(file)` | Load and run a JS file in the document. |
| `includeScripts(scripts)` | Load script URLs. |
| `downloadFile(file, name)` | Trigger a browser download. |
| `getFileURL(file)` | Translate a server path to a URL. |
| `getFileDirectory(file)` | Directory portion (with trailing `/`). |
| `getFileName(file)` | Basename. |
| `getFileExtension(file)` | Extension. |
| `setBaseURL(url)` / `getBaseURL()` | Override / read the base URL. |

### `URLParameters`

Parses `window.location.href` query parameters (with JSON typing).

| Method | Description |
|--------|-------------|
| `getParameter(name)` | Returns the URL parameter value (or `undefined`). |
| `parseParameters(params)` | Apply URL-provided values onto a params object. |

## Paths and exposed directories

Paths sent to the server are **relative to the server root**. Only the exposed
sub-directories are accessible (defaults: `data`, `code`, plus hidden `cache`,
`actions`, and `home`). Writing to the root itself or arbitrary absolute paths
is rejected by the server. Use `data/...` or `code/...` prefixes.

## Examples

See [`examples/`](examples/) — small HTML pages served over HTTP
(`<script type="module">` importing the bundled `dist/desk-web.mjs`):

- `example-01-actions.html` — connect and list/run actions
- `example-02-filesystem.html` — list a directory and read/write a file
- `example-03-streaming.html` — run an action with streaming output + kill
- `example-04-access-key.html` — issue / revoke / check status of a temporary
  access key (works with `?username=...&password=...` or `?accessKey=...`)

Run any static server from the package root, e.g.:

```bash
npx serve .
# then open http://localhost:3000/examples/example-01-actions.html?baseURL=...&username=...&password=...
```

The desk server itself can serve these at `/web/...`: `npm run build` copies
each example page into `dist/` (rewriting its bundle import to `./desk-web.mjs`,
which sits next to it), and a `web` dataDir declared in the desk server's
`extensions/desk-web.json` points at `dist/`. After `npm run build` in
`desk-web`, start the desk server and open
`http://localhost:PORT/web/example-01-actions.html?username=...&password=...`.
No express route or extra server dependency is required — the pages and bundle
are served as ordinary static files through the desk server's exposed
directories.

## Development

```bash
npm install
npm run build          # esbuild -> dist/desk-web.mjs + dist/desk-web.cjs
npm test               # unit tests (node:test)
npm run test:integration   # launches a real desk server (DESK_ROOTDIR) and tests over Socket.IO
```

The integration test spawns the desk server with a temporary `DESK_ROOTDIR` on
a free `PORT`, connects with default credentials (`$USER` / `password`), and
verifies actions, filesystem round-trips, promise resolution, streaming output,
cached-result log replay, and kill.

## How it relates to DESK

`desk-web` is a clean-room promise-based reimplementation of the non-widget
core of the DESK client (`desk.Actions`, `desk.FileSystem`,
`desk.URLParameters`), without the UI toolkit. Excluded by design: the
widgets/UI, `AddLibs` (THREE/lodash/d3 injection), and `Random`.

## License

BSD-3-Clause. See [LICENSE](LICENSE).
