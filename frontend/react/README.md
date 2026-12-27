# React application

The React package provides the application shell, login, consent, profile,
chat, calls, notifications, integrations, help and operator settings.
Its Vite build compiles the business services, stores and repositories from
`../common/src` against the React runtime in `src/runtime`. The package and
its tests only need the `common` and `react` frontend directories. The shared
stores use Preact signals with React’s `useSyncExternalStore` hook. React
components handle rendering and interactions. The React service scope binds
the stores to the browser’s Fetch API, history and lifecycle events.
The installed npm package runs with React and React DOM. Its components
come from the React version of `@fssrepository/myscoutee-components`.

## Install and verify

Use the Node version from `.nvmrc` and configure read access to GitHub
Packages for the `@fssrepository` scope. From `frontend/react`, run

```sh
npm ci
npm test -- --watch=false
npm pack
```

The test command runs the React views and runtime specs, then the common
business suites using React’s service scope. The test-only provider helper
applies service overrides and disposes the scope after each case.

The prepack script builds the ES modules, CSS and assets. For local checks
before Components is published, cache the exact Components tarball with
`npm cache add /path/to/components.tgz` before running `npm ci --prefer-offline`.
The tarball's version and integrity must match `package-lock.json`. The
Components release must be available to CI before the corresponding Base
release runs. A Base release uses one compatibility version for all targets.
The React package uses the `X.Y.Z-react` suffix. The Components peer is
versioned independently.

## Host integration

The host sets its base URL, imports the styles and mounts one application
per document. The `environment` and `options` values describe the deployment
for the lifetime of that application.

```jsx
import { createRoot } from 'react-dom/client';
import { Application } from '@fssrepository/myscoutee-base';
import '@fssrepository/myscoutee-components/styles/fonts.css';
import '@fssrepository/myscoutee-components/style.css';
import '@fssrepository/myscoutee-base/style.css';

createRoot(document.getElementById('root')).render(
  <Application environment={environment} options={options}/>
);
```

Use `environment.activitiesDataSource` to choose `local` or `http`. Supply
`apiBaseUrl`, `production`, `bootstrapOffsetInDays`, `serviceWorkerEnabled`,
`firebaseLoginEnabled` and `firebaseMessagingEnabled` with that deployment.
The HTTP deployment uses the same runtime status and consent HTML elements
as the Angular client.

Set `options.storagePrefix`, `packageVersion`, `catalogVersion`, `seedVersion`
and the landing title `productName` before mounting. Optional `tables`,
`seed({ db })`, `guideFields` and `loadMemberPages()` register host features.
The asynchronous page loader returns entries with a `menu` and a React
`component`. The menu's `id` selects the page in `/home?page=...`.
Base wraps each page in a popup and passes the current `user`, `environment`,
`params`, `identity()`, `t(key, values)`, `services`, `open(id, params)` and
`close()`. Use `services.isLocalRouteEnabled(path)` and
`services.request(path, params, signal)` for the same route selection,
session headers and cancellation behavior as the shell.

Demo entry normally waits for the visitor to pick a profile. To preselect
a known demo profile after consent, set `options.demoSelector` to
`{ mode: 'member', autoSelectUserId: 'demo-id' }` in the host. Selection
is scoped to the original role. A missing ID shows a retry action.
Use a trusted host setting and keep it independent of URL parameters.
The selector also accepts `title`, `subtitle`, `selectableModes`, `users`,
`acceptsUser(user, mode)`, `onNewProfile()` and `onClose()`.
Operator entry stays restricted to the operator role.

Copy `dist/assets` from the package to the host's `assets` directory and
provide the host's language catalogs at `assets/i18n`. The call client
loads `assets/chat-call-crypto/index_bg.wasm`. The entry heading uses
`assets/fonts/unifrakturmaguntia/UnifrakturMaguntia-Book.ttf`. The font's
SIL Open Font License is included in that directory.

## Source and attribution

Base incorporates the Angular client from MyScoutee Template
(`fssrepository/myscoutee-template-frontend`, revision `6dbc52d`).
The React implementation adapts the client to React and shares the Base
business layer. The package includes the Base license in `dist/LICENSE`,
the original CC BY 4.0 license in `dist/LICENSE-template` and the separate
artwork permissions in `dist/BRANDING.md`.
