# myscoutee-base

Shared business modules for MyScoutee and its template, built at one compatibility
version across Java, Go and Rust. UI and technological components remain in
`myscoutee-components`.

- [Numbered extraction plan](guides/development/extraction/SHARED_BUSINESS_MODULES_PLAN.md)
- [Existing source comparison](guides/development/extraction/20261017-template-myscoutee-source-comparison.md)
- [Implementation progress](guides/development/extraction/PROGRESS.md)

## Build selection

`python3 config/packaging/packages.py plan` shows the shared version and
selected targets. The defaults are `server/go`, `frontend/angular` and
`mobile/android`. Run `python3 config/packaging/packages.py build` to test and
package that selection. Run `collect` with the same settings to check the
revision, version and file hashes.

Each application selects `server`, `frontend` and a `mobile` array under
`matrix` in the CI catalog. The generated `config/ci/project.json` lists the
combined Base targets once. Use `[]` for web only. For a local selection
`BASE_TARGETS` accepts a comma-separated list or `all`.

Run `python3 config/packaging/packages.py set-version X.Y.Z-snapshot` once
for the whole matrix. Use `X.Y.Z` for a release after its dependencies
are published. Only the selected packages are built.

## Frontend packages

The [Angular application](frontend/angular/README.md) and
[React application](frontend/react/README.md) ship as separate versions of
`@fssrepository/myscoutee-base`. Select the framework with the matching
`-angular` or `-react` suffix. Both use the Base business services, local
repositories and HTTP routes. The host supplies its identity, translations,
member pages and demo data.

Run `BASE_TARGETS=angular,react python3 config/packaging/packages.py build`
from this directory to build, test and stage the two frontend archives.
The release matrix uses the same package targets. Coordinate version changes
through `config/packaging/packages.py set-version X.Y.Z` for the whole Base
release. Each frontend declares its own compatible Components dependency.

The GitHub Actions variable `SKIP_FRONTEND_TESTS` defaults to `false`. Setting
it to `true` skips only `npm test` for Angular and React. Both packages still
build and pass through the archive checks.

For a focused local run in `frontend/angular`, use `npm run test:ui` for Angular
or `npm run test:shared` for the common code. In `frontend/react`, use
`npm run test:ui -- --reporter=default` or
`npm run test:shared -- --reporter=default` to keep the last Sonar reports.
The React shared suite also checks the React service scope.

## Server libraries

The original three source trees mirror the same `common` and `domain` packages under
`server/java/src/main/java/com/raxim/myscoutee`, `server/go` and `server/rust/src`.
The consuming server selects one implementation at build time. Base has no
standalone runtime image.

| Library | 1.6.0 dependency | Monolith |
| --- | --- | --- |
| Java | Maven platform `1.6.0-java` | Select individual modules |
| Go | `github.com/fssrepository/myscoutee-base/server/go` at `v1.6.0-go` | Import only the required packages |
| Rust | `myscoutee-base` at `=1.6.0-rust` | Default Cargo features |

The template also consumes `server/python`, `server/nodejs`, `server/dotnet`
and `server/php` as Docker build contexts from the sibling Base checkout.
They keep shared code in `common/` and `domain/`. The template server owns
the entry points, sample application and product resources. The full
MyScoutee backend continues to select Java, Go or Rust.

Native development builds resolve Go and Rust from a sibling Base checkout.
The application Docker builds supply only the selected directory as a named
build context. The Go module uses the subdirectory tag `server/go/v1.6.0-go`.
Rust uses a version-checked path dependency. Distributed builds can import the
Go transport packages or enable the Rust `transport` feature explicitly.

For focused checks, run `go test ./common/security/media ./domain/email/service
./domain/localization/service` from `server/go` and
`cargo test --release --locked --lib --features transport` from `server/rust`.

## Java Maven releases

The Java applications consume versioned binary dependencies. Monolith builds
leave the optional microservice transport modules out of the dependency graph.

From `server/java/`, run `./gradlew publishRelease` to test and stage the complete
compatible module set in `server/java/build/repository`. The current version is in
`server/java/gradle.properties`; `-Pversion=...` selects another release version for
the whole set. This stages artifacts locally and does not publish externally.

Both applications pin the base version in `server/app/java/gradle/libs.versions.toml`.
The default Maven repository is
`https://maven.pkg.github.com/fssrepository/myscoutee-base`. They import the
`platform` BOM and select individual modules from the same release.
No sibling source checkout or locally staged repository is required.
Set `MYSCOUTEE_BASE_REPOSITORY` or `-PmyscouteeBaseRepository=...` only for an
explicit alternative repository.

Store `gpr.user` and `gpr.key` in the private `~/.gradle/gradle.properties`, or
supply `GITHUB_ACTOR` and `GITHUB_TOKEN`. GitHub Packages requires a token with
package-read permission for consumers. Never commit this credential file.
Docker development mounts it read-only into the Gradle user home; E2E image
builds use a BuildKit secret. `MYSCOUTEE_GITHUB_PACKAGES_PROPERTIES` can select a
different private credential file. Credentials are not copied into image layers.

Push the annotated Git tag matching the product version, for example `v1.6.0`,
to publish a release. The versioned GitHub Actions workflow checks tag identity,
runs the native module checks, publishes every module and the BOM to GitHub
Packages, and verifies the staged artifacts against the SHA-256 manifest.
Use `releaseArchive` to produce a Maven repository ZIP locally.
Runtime monolith/KVM qualification remains a separate checkpoint.

Sonar analysis is configured in `config/sonarqube/`. Run
`./gradlew :jacocoTestReport prepareSonar --parallel` from `server/java/`, then `./run.sh ../myscoutee-base scan backend` from
`../myscoutee-sonarqube`. This uses the same explicitly started SonarQube server
as the applications. Scanning never builds code or starts another server.
The Gradle report task runs the existing module tests, collects their native
JUnit XML in `server/java/build/sonar-test-results` and aggregates JaCoCo coverage in
`server/java/build/reports/jacoco.xml`. The versioned Sonar properties import both.
Generated reports remain ignored; no credentials or generated XML are committed.

For frontend coverage, run `npm run test:coverage` in `frontend/angular` and
then in `frontend/react`. Each command prepares its test and coverage reports
relative to `frontend/`. From `../myscoutee-sonarqube`, run
`./run.sh ../myscoutee-base scan frontend` to import both sets of reports into
`myscoutee-base-frontend`. The dashboard shows Angular, React and shared code
separately. Each renderer reports coverage for code it exercises in
`frontend/common/src`. Sonar combines hits by source file. Both test runs
exercise the shared suite, so its tests count twice in the execution total.

## Frontend snapshots

For local development run `python3 config/packaging/packages.py snapshot angular`
or select `react` before the first `npm ci`. The command builds the Components
commit in `config/ci/project.json` and checks the archive against the selected
lockfile. The matrix performs the same step. Published dependencies use the
registry. A release must have published dependencies and release versions.
