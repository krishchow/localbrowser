# localbrowser bridge extension

A fork of the [Playwright Extension](https://github.com/microsoft/playwright/tree/main/packages/extension)
(Apache-2.0, © Microsoft Corporation), taken at commit `e37c0154b5ba3016ff215a628dd05238c6c993e7`
(2026-12-25, extension 0.7.0). `UPSTREAM-design.md` is upstream's design document, unchanged.

Upstream expects every client to start the browser with a connect-page URL and to listen on a
random loopback port. A client in a container can do neither, so this fork adds a second way in.

## What the fork changes

| File | Change |
| --- | --- |
| `src/controlChannel.ts` (new) | One WebSocket to the gateway on a fixed loopback port, paired with a shared secret (HMAC both ways). The gateway asks for sessions, approvals, show/hide and stop over it. |
| `src/approvalPrompter.ts`, `src/ui/approve.*` (new) | The approval and review prompt window, with what the gateway read from the page (form destination and values, a picture with the target outlined), and a system notification for each prompt. |
| `src/connectionBroker.ts` | `connectDirect` (a session without the connect page, in a minimized window or the current one), `setSessionVisible`, `disconnectAll`. |
| `src/background.ts`, `src/types.ts` | Wiring and messages for the above. |
| `src/ui/manage.tsx`, `src/ui/tabItem.tsx` | Gateway status, **Stop all sessions**, the name. |
| `manifest.json` | Name, a key of its own (id `hdoemgdimbjpclfcnlmbcoeggehhpkgo`, so it can sit beside the real Playwright Extension), the `alarms` and `notifications` permissions. |
| `scripts/write-gateway-config.mjs` (new) | Writes `dist/gateway.json` (port and pairing secret) from the repo's `.env`. |

Everything else, including tab ownership, tab groups and the list of refused CDP methods, is upstream's.
The upstream connect page still works for ordinary Playwright clients.

## Build and load

```sh
npm ci
npm run build        # needs ../.env (scripts/init-env.sh at the repo root)
```

Then in Chrome: `chrome://extensions` → Developer mode → **Load unpacked** → pick `extension/dist`.
Rebuild and press the reload arrow on the extension card after changing `EXTENSION_SECRET` or `BRIDGE_PORT`.

`dist` is the folder Chrome runs, so a build there changes the installed extension. To build a copy
for testing, set `EXTENSION_OUT` (and `BRIDGE_PORT` for a second gateway), as the end-to-end test does:
`EXTENSION_OUT=$PWD/../.build/extension-e2e BRIDGE_PORT=8798 npm run build`.

## Updating from upstream

Copy upstream's `packages/extension` over this directory, then re-apply the rows above; the
changed upstream files carry a `Modified for localbrowser` line under their licence header.
Run `gateway/test/e2e.ts` afterwards: it exercises every added path.
