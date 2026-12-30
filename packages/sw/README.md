# @pwduck/sw

A service worker with hashed precache and app updates, generated after the app is built. Not
published on npm yet.

At build time, with Node 24:

```ts
import { buildServiceWorker } from "@pwduck/sw/build";

const { version } = await buildServiceWorker("dist"); // writes sw.js and version.json
```

In the page:

```ts
import { registerApp } from "@pwduck/sw";

const app = await registerApp({ onUpdateReady: (reload) => showUpdateButton(reload) });
// call app.check() when the server says there is a new version
```
