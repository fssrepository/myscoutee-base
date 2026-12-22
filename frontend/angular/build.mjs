import { readFileSync, rmSync } from 'node:fs';
import { createCompilerHost, formatDiagnostics, performCompilation, readConfiguration } from '@angular/compiler-cli';
import { compile } from 'sass';
import ts from 'typescript';

// Preserve the existing lazy import boundaries for the application builder.
const { options, rootNames, errors } = readConfiguration('tsconfig.app.json');
if (errors.length) throw new Error(formatDiagnostics(errors));
rmSync('dist', { recursive: true, force: true });
const host = createCompilerHost({ options });
host.readResource = path => path.endsWith('.scss')
  ? compile(path, { loadPaths: ['node_modules'], style: 'compressed' }).css
  : readFileSync(path, 'utf8');
const { diagnostics } = performCompilation({ rootNames, options, host });
if (diagnostics.length) console.error(formatDiagnostics(diagnostics));
if (diagnostics.some(d => d.category === ts.DiagnosticCategory.Error)) process.exit(1);
