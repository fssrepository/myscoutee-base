// Both runners report paths relative to their own workspace. Sonar indexes
// the two renderers and the shared sources from their parent directory.
import { readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';

for (const path of process.argv.slice(2)) {
  const pattern = path.endsWith('.xml') ? /(<file path=")([^"]+)/g : /^(SF:)([^\r\n]+)/gm;
  const report = readFileSync(path, 'utf8');
  const normalized = report.replace(pattern, (match, prefix, file) =>
    /^(angular|common|react)\//.test(file) ? match :
    prefix + relative('..', resolve(file)).split(sep).join('/')
  );
  if (report !== normalized) writeFileSync(path, normalized);
}
