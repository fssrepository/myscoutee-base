# Angular application

The npm package owns the default application, its lazy pages, shared business services and styles.
An application calls `startApplication(environment, options)` before importing services that
read storage keys. The storage prefix and build, catalog and seed versions belong to the consumer.
The default member page supports chat. Optional member pages, guide entries, database tables
and demo data are registered by the consuming application.

Use the Node version from `.nvmrc` and configure read access to GitHub Packages.

```sh
npm ci
npm test -- --watch=false
npm pack
```

The Angular compiler reads shared services, stores and repositories from
`../common/src`. Tests include the shared business suites and the Angular
views. Packing compiles Angular in partial mode and stages the common assets
and branding files at their existing package paths. The consuming Angular builder links components
and retains the dynamic imports. Use the resulting tarball for local verification before
publishing. For a lockfile pinned to the same build, use `npm cache add /path/to/package.tgz`
followed by `npm ci --offline` in the consumer with its other dependencies cached.

For an unpublished Components snapshot, first run `npm ci`, `npm run build`
and `npm run prepare:release` in the matching myscoutee-components checkout.
Run `npm pack --ignore-scripts` inside its `dist` directory and cache the
resulting tarball with `npm cache add /path/to/components.tgz` before installing
this package's dependencies. Both applications need the same two cached
tarballs. The package versions and integrity hashes must match the lockfiles.

## Static files

Copy `assets/icon` and `assets/logo` from the installed package to the same
paths in the app. Projects with their own identity can supply their own
files there. See [branding permissions](../common/BRANDING.md). Only the default
entry title uses `assets/fonts/unifrakturmaguntia`. The unmodified font
and its SIL Open Font License are included together.

## Source and attribution

This package incorporates the Angular client from MyScoutee Template
(`fssrepository/myscoutee-template-frontend`, revision `6dbc52d`).
The original [CC BY 4.0 license](LICENSE-template) accompanies the source.
The application has been adapted for package consumption, optional member pages
and services shared with MyScoutee Backend.
