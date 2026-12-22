const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const ios = path.resolve(__dirname, '..');
const frontend = path.resolve(process.env.WEB_DIR);
const fromFrontend = createRequire(path.join(frontend, 'package.json'));
const esbuild = fromFrontend('esbuild');
const { PNG } = fromFrontend('pngjs');
const prod = path.join(frontend, 'prod');
const read = file => fs.readFileSync(path.join(prod, file));
const resources = path.join(ios, 'build/AppResources');
const icons = path.join(ios, 'build/Assets.xcassets/AppIcon.appiconset');
fs.mkdirSync(resources, { recursive: true });
fs.mkdirSync(icons, { recursive: true });

// WebKit uses the server origin for API and media. Inline the selected web
// build's module and stylesheet so first paint works without that server.
let html = read('index.html').toString();
const entry = html.match(/<script (?=[^>]*type="module")[^>]*src="((?:\.\/assets\/)?[\w.-]+\.js)"[^>]*><\/script>/);
const style = html.match(/<link rel="stylesheet"[^>]*href="((?:\.\/assets\/)?[\w.-]+\.css)"/)?.[1];
if (!entry || !style) throw new Error('Unrecognized web build');
const [tag, main] = entry;
const angular = path.basename(frontend) === 'angular';
if (angular && JSON.parse(read('startup-bundles.json')).main !== main) throw new Error('Unexpected Angular entry');
function bundle(file) {
  const result = esbuild.buildSync({
    entryPoints: [path.join(prod, file)], write: false, format: 'esm', bundle: true,
    minify: true, target: 'safari16.4', legalComments: 'inline', metafile: true,
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl' }
  });
  if (result.outputFiles.length !== 1 || Object.values(result.metafile.outputs).some(output => output.imports.some(item => !item.path.startsWith('data:'))))
    throw new Error('Unexpected external module in ' + file);
  return result.outputFiles[0].text;
}
const css = bundle(style);
const js = bundle(main);
if ((angular && !js.includes('MyScouteeMobile')) || /<\/script\b/i.test(js)) throw new Error('Invalid iOS application script');
if (html.includes('src="assets/logo/heart.webp"')) {
  html = html.replace('src="assets/logo/heart.webp"', 'src="data:image/webp;base64,' + read('assets/logo/heart.webp').toString('base64') + '"');
}
html = html.replace(/<script id="myscoutee-landing-debug-recorder"[^>]+><\/script>/, '')
  .replace(/<link rel="(?:modulepreload|stylesheet|preload|manifest|apple-touch-icon|icon)"[^>]*>/g, '')
  .replace('</head>', () => '<style>' + css + '</style></head>')
  .replace(tag, () => '<script type="module">' + js + '</script>');
fs.writeFileSync(path.join(resources, 'index.html'), html);
fs.copyFileSync(path.join(prod, '3rdpartylicenses.txt'), path.join(resources, '3rdpartylicenses.txt'));

// App Store icons must be opaque RGB. Reuse the frontend's 1024-pixel artwork.
const customIcon = path.join(process.env.MOBILE_DIR, 'ios/AppIcon.png');
const icon = PNG.sync.read(fs.existsSync(customIcon) ? fs.readFileSync(customIcon) : read('assets/icon/myscoutee-meta-app-icon-1024.png'));
if (icon.width !== 1024 || icon.height !== 1024) throw new Error('Expected a 1024px app icon');
fs.writeFileSync(path.join(icons, 'AppIcon.png'), PNG.sync.write(icon, { colorType: 2 }));
const info = { author: 'xcode', version: 1 };
fs.writeFileSync(path.join(icons, '../Contents.json'), JSON.stringify({ info }));
fs.writeFileSync(path.join(icons, 'Contents.json'), JSON.stringify({ info,
  images: [{ idiom: 'universal', platform: 'ios', size: '1024x1024', filename: 'AppIcon.png' }] }));
console.log('Packaged web document, styles and app icon for iOS');
