import { dirname, relative, resolve } from 'node:path';
import { cpSync, readFileSync, rmSync } from 'node:fs';
import { createCompilerHost, formatDiagnostics, performCompilation, readConfiguration } from '@angular/compiler-cli';
import { compile } from 'sass';
import ts from 'typescript';

// Preserve the existing lazy import boundaries for the application builder.
const { options, rootNames, errors } = readConfiguration('tsconfig.app.json');
if (errors.length) throw new Error(formatDiagnostics(errors));
rmSync('dist', { recursive: true, force: true });
const host = createCompilerHost({ options });
// The Angular compiler identifies decorators by their owning module before
// TypeScript resolves paths. Bind the shared runtime at this boundary.
const runtime = {
  runtime: '@angular/core', lifecycle: '@angular/core/rxjs-interop',
  http: '@angular/common/http', document: '@angular/common', router: '@angular/router'
};
const shared = resolve('../common/src') + '/';
const sourceFile = host.getSourceFile.bind(host);
host.getSourceFile = (name, language, ...rest) => {
  const source = sourceFile(name, language, ...rest);
  if (!source || !name.startsWith(shared) || !source.text.includes('@platform/runtime')) return source;
  return ts.createSourceFile(name, source.text.replaceAll("'@platform/runtime'", "'@angular/core'"), language, true);
};
// Preserve public subpaths under dist for both source roots.
const emit = host.writeFile.bind(host);
host.writeFile = (name, content, ...rest) => {
  const output = name.replace(/dist\/(?:angular|common)\/src\//, 'dist/');
  if (/\.(?:js|ts)$/.test(output)) {
    const local = ref => {
      const path = relative(dirname(output), resolve('dist', ref)).replaceAll('\\', '/');
      return path.startsWith('.') ? path : './' + path;
    };
    content = content.replace(/(['"])@common\/([^'"]+)\1/g, (_, quote, ref) => quote + local(ref) + quote)
      .replace(/(['"])@assets\/([^'"]+)\1/g, (_, quote, ref) => quote + local('../assets/' + ref) + quote)
      .replace(/(['"])@platform\/(\w+)\1/g, (_, quote, key) =>
        quote + (key === 'options' ? local('application') : runtime[key]) + quote);
  }
  emit(output, content, ...rest);
};
host.readResource = path => path.endsWith('.scss')
  ? compile(path, { loadPaths: ['node_modules'], style: 'compressed' }).css
  : readFileSync(path, 'utf8');
const { diagnostics } = performCompilation({ rootNames, options, host });
if (diagnostics.length) console.error(formatDiagnostics(diagnostics));
if (diagnostics.some(d => d.category === ts.DiagnosticCategory.Error)) process.exit(1);
for (const name of ['assets', 'BRANDING.md', 'LICENSE-template']) cpSync('../common/' + name, name, { recursive: true });
