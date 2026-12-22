#!/usr/bin/env node
import { cpSync, readFileSync, writeFileSync } from 'node:fs';

const target = process.argv[2];
if (!['prod', 'dev', 'e2e', 'docs'].includes(target)) throw new Error('Expected prod, dev, e2e or docs');
const app = JSON.parse(readFileSync('package.json', 'utf8'));
const version = process.env.MYSCOUTEE_VERSION || app.version;
const title = app.productName;
if (!title || /[<>&]/.test(title)) throw new Error('Invalid productName');
const source = new URL('../dist/', import.meta.url);
cpSync(source, target, { recursive: true });
const html = readFileSync(new URL('index.html', source), 'utf8');
writeFileSync(target + '/index.html', html.replace('<title>MyScoutee</title>', () => '<title>' + title + '</title>'));
writeFileSync(target + '/app-version.json', JSON.stringify({ version }) + '\n');
