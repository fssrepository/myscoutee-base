#!/usr/bin/env python3
"""Stage versioned Base packages locally or in a CI matrix. No publication."""
import argparse
import base64
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import urllib.error
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[2]
SERVER_TARGETS = ('java', 'go', 'rust', 'python', 'nodejs', 'dotnet', 'php')
MOBILE_TARGETS = ('android', 'huawei', 'ios')
NPM_TARGETS = ('angular', 'react', 'nodejs', *MOBILE_TARGETS)
TARGETS = (*SERVER_TARGETS, 'angular', 'react', *MOBILE_TARGETS)
VERSION = re.compile(r'(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)')


def targets(selection):
    if selection == 'all':
        return list(TARGETS)
    if not selection:
        names = json.loads((ROOT / 'config/ci/project.json').read_text())['targets']
    else:
        names = [name.strip() for name in selection.split(',')]
    if not isinstance(names,list) or not names:
        raise ValueError('Select at least one Base target')
    if len(set(names)) != len(names) or not set(names) <= set(TARGETS):
        raise ValueError(f'Expected unique targets from {TARGETS}')
    return names


def directory(name):
    if name in MOBILE_TARGETS:
        return ROOT / 'mobile' / name
    return ROOT / ('frontend' if name in ('angular', 'react') else 'server') / name


def version():
    value = re.search(r'^version=(.+)-java$', (directory('java') / 'gradle.properties').read_text(), re.M)
    if not value or not VERSION.fullmatch(value[1].removesuffix('-snapshot')):
        raise ValueError('Expected X.Y.Z-java or X.Y.Z-snapshot-java')
    return value[1]


def package_version(target, product):
    if os.environ.get('GITHUB_REF_TYPE') == 'tag' or os.environ.get('CI_COMMIT_TAG'):
        if product.endswith('-snapshot'):
            raise ValueError('Cannot release a Base snapshot')
        if target in ('angular', 'react'):
            manifest = json.loads((directory(target) / 'package.json').read_text())
            if '-snapshot-' in manifest['peerDependencies']['@fssrepository/myscoutee-components']:
                raise ValueError(f'Cannot release {target} with snapshot dependencies')
    return product + '-' + target


def metadata(replacement=None):
    """Update only the candidate checkout. Validate all pins before writing any file."""
    current = version()
    if replacement is not None and not VERSION.fullmatch(replacement.removesuffix('-snapshot')):
        raise ValueError('Expected X.Y.Z or X.Y.Z-snapshot')
    edits = {}
    for target, filename, pattern in [
        ('java', 'gradle.properties', r'^version=({})$'),
        ('rust', 'Cargo.toml', r'^version = "({})"$'),
        ('rust', 'Cargo.lock', r'^name = "myscoutee-base"\nversion = "({})"$'),
        ('dotnet', 'MyScoutee.Base.csproj', r'<Version>({})</Version>')
    ]:
        path = directory(target) / filename
        source = path.read_text()
        matches = list(re.finditer(pattern.format(re.escape(current + '-' + target)), source, re.M))
        if len(matches) != 1:
            raise ValueError(f'Inconsistent version in {filename}')
        start, end = matches[0].span(1)
        if replacement:
            edits[path] = source[:start] + replacement + '-' + target + source[end:]
    for target in NPM_TARGETS:
        for filename in ('package.json', 'package-lock.json'):
            path = directory(target) / filename
            source = path.read_text()
            data = json.loads(source)
            old = package_version(target, current)
            entries = [data] if filename == 'package.json' else [data, data['packages']['']]
            if any(item['version'] != old for item in entries):
                raise ValueError(f'Inconsistent version in {path}')
            if target == 'huawei':
                if entries[-1]['peerDependencies']['@fssrepository/myscoutee-base-mobile'] != current + '-android':
                    raise ValueError('Huawei requires the matching Android version')
                if replacement:
                    source = source.replace('"' + current + '-android"', '"' + replacement + '-android"')
            if replacement:
                edits[path] = source.replace('"version": "' + old + '"',
                                            '"version": "' + replacement + '-' + target + '"', len(entries))
    for path, content in edits.items():
        path.write_text(content)
    return current


def run(*args, cwd=ROOT, capture=False):
    return subprocess.run(args, cwd=cwd, check=True, text=True, capture_output=capture).stdout


def maven_published(directory, product, revision):
    """Reuse a completed Maven step only if every immutable artifact matches."""
    version = product + '-java'
    archive = directory / f'myscoutee-base-{version}-maven.zip'
    verify_maven(archive, version, revision)
    with zipfile.ZipFile(archive) as staged:
        manifest = json.loads(staged.read('release-manifest.json'))
    credentials = os.environ['GITHUB_ACTOR'] + ':' + os.environ['GITHUB_TOKEN']
    auth = 'Basic ' + base64.b64encode(credentials.encode()).decode()
    root = 'https://maven.pkg.github.com/fssrepository/myscoutee-base/'
    checked = 0
    for module in manifest['artifacts']:
        for item in module['files']:
            request = urllib.request.Request(root + item['path'])
            request.add_unredirected_header('Authorization', auth)
            try:
                with urllib.request.urlopen(request, timeout=60) as response:
                    checksum = hashlib.sha256(response.read()).hexdigest()
            except urllib.error.HTTPError as error:
                if error.code == 404 and checked == 0:
                    return False
                raise
            if checksum != item['sha256']:
                raise ValueError(f"Different Maven artifact already published: {item['path']}")
            checked += 1
    return True


def verify_maven(archive, expected, revision):
    with zipfile.ZipFile(archive) as staged:
        manifest = json.loads(staged.read('release-manifest.json'))
        if (manifest['sourceDirty'] or manifest['version'] != expected
                or manifest['sourceRevision'] != revision or not manifest['artifacts']):
            raise ValueError('Maven package must match a clean release revision')
        jars = 0
        for module in manifest['artifacts']:
            if module['version'] != expected or not module['files']:
                raise ValueError('Incomplete Maven module')
            for item in module['files']:
                if hashlib.sha256(staged.read(item['path'])).hexdigest() != item['sha256']:
                    raise ValueError(f"Bad Maven checksum for {item['path']}")
                jars += item['path'].endswith('.jar')
        if not jars:
            raise ValueError('Missing Maven JAR files')


def cache_snapshot(target):
    """Prepare a verified local archive only for an explicit snapshot dependency."""
    if target not in ('angular', 'react'):
        raise ValueError('Expected an Angular or React workspace')
    package = '@fssrepository/myscoutee-components'
    lock = json.loads((directory(target) / 'package-lock.json').read_text())
    pin = lock['packages']['node_modules/' + package]
    if not pin['version'].endswith('-snapshot-' + target):
        return None
    if os.environ.get('GITHUB_REF_TYPE') == 'tag' or os.environ.get('CI_COMMIT_TAG'):
        raise ValueError('Publish and lock Components before tagging Base')
    config = json.loads((ROOT / 'config/ci/project.json').read_text())
    revision = config['frontend_snapshots']['components'][target]
    if not re.fullmatch(r'[0-9a-f]{40}', revision):
        raise ValueError('Pin the Components snapshot to a Git commit')
    filename = 'fssrepository-myscoutee-components-' + pin['version'] + '.tgz'
    destination = ROOT / 'build/snapshots' / filename
    if pin['resolved'] != 'file:../../build/snapshots/' + filename:
        raise ValueError('Components snapshots must use the local archive')
    def matches(path):
        checksum = base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()
        return 'sha512-' + checksum == pin['integrity']
    if destination.is_file() and matches(destination):
        return destination
    with tempfile.TemporaryDirectory() as work:
        path = Path(work)
        run('git', 'init', '-q', cwd=path)
        run('git', 'fetch', '--depth=1', 'https://github.com/fssrepository/myscoutee-components.git',
            revision, cwd=path)
        run('git', 'checkout', '-q', '--detach', revision, cwd=path)
        run('npm', 'ci', '--ignore-scripts', '--no-fund', '--no-audit', cwd=path)
        workspace = 'packages/' + target
        run('npm', 'run', 'build', '-w', workspace, cwd=path)
        if target == 'angular':
            run('npm', 'run', 'prepare:release', '-w', workspace, cwd=path)
        run('node', 'scripts/pack.mjs', target, cwd=path)
        archive = path / 'build/packages' / target / filename
        if not matches(archive):
            raise ValueError(f'Components snapshot does not match the {target} lock')
        destination.parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(archive, destination)
        return destination


def stage(target, product, revision, root):
    cwd = directory(target)
    release = package_version(target, product)
    out = root / target
    out.mkdir(parents=True, exist_ok=True)
    label = 'myscoutee-base-' + release
    if target == 'java':
        run('./gradlew', '--no-daemon', '--parallel', 'publishRelease', 'releaseArchive', cwd=cwd)
        name = label + '-maven.zip'
        verify_maven(cwd / 'build/releases' / name, release, revision)
        shutil.copyfile(cwd / 'build/releases' / name, out / name)
    elif target in NPM_TARGETS:
        if target in ('angular', 'react'):
            skip_tests = os.getenv('SKIP_FRONTEND_TESTS') or 'false'
            if skip_tests not in ('true', 'false'):
                raise ValueError('SKIP_FRONTEND_TESTS must be true or false')
            cache_snapshot(target)
            run('npm', 'ci', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund', cwd=cwd)
            run('npm', 'run', 'build', cwd=cwd)
            if skip_tests == 'true':
                print('::notice::Skipping frontend unit tests (SKIP_FRONTEND_TESTS=true)')
            else:
                run('npm', 'test', '--', '--watch=false', cwd=cwd)
        else:
            for path in sorted(cwd.glob('**/*.mjs')):
                if 'node_modules' not in path.parts:
                    run('node', '--check', path)
        result = run('npm', 'pack', '--json', '--ignore-scripts', '--pack-destination', out, cwd=cwd, capture=True)
        name = json.loads(result)[0]['filename']
        with tarfile.open(out / name) as package:
            info = json.load(package.extractfile('package/package.json'))
            if info['version'] != release or info.get('private'):
                raise ValueError(f'Invalid npm release metadata in {name}')
            if target == 'angular':
                package.getmember('package/dist/application.js')
            if target == 'react':
                for asset in ('application.js', 'style.css', 'LICENSE', 'LICENSE-template', 'BRANDING.md',
                              'assets/icon/android-chrome-512x512.png',
                              'assets/chat-call-crypto/index_bg.wasm'):
                    package.getmember('package/dist/' + asset)
            if target in MOBILE_TARGETS:
                if target == 'android':
                    package.getmember('package/gradle/wrapper/gradle-wrapper.jar')
                    package.getmember('package/app/src/main/AndroidManifest.xml')
                elif target == 'huawei':
                    package.getmember('package/src/main/AndroidManifest.xml')
                else:
                    package.getmember('package/MyScoutee.xcodeproj/project.pbxproj')
                for script in info.get('bin', {}).values():
                    package.getmember('package/' + script)
                if any(Path(p).name in {'google-services.json', 'keystore.properties', 'local.properties',
                                         'GoogleService-Info.plist'} or p.endswith(('.keystore', '.jks', '.apk'))
                       for p in package.getnames()):
                    raise ValueError('Private mobile input in package')
    elif target == 'dotnet':
        name = f'MyScoutee.Base.{release}.nupkg'
        run('docker', 'run', '--rm', '--user', f'{os.getuid()}:{os.getgid()}', '-e', 'HOME=/tmp',
            '-v', f'{cwd}:/source:ro', '-v', f'{out}:/out', 'mcr.microsoft.com/dotnet/sdk:11.0',
            'sh', '-ec', 'cp -r /source /tmp/src && cd /tmp/src && dotnet restore --locked-mode && '
            'dotnet pack --configuration Release --no-restore --output /out')
    else:
        if target == 'go':
            run('go', 'test', '-mod=readonly', '-count=1', './...', cwd=cwd)
        # Keep the existing module, Composer, requirements and path-dependency roots.
        name = label + '.tar.gz'
        # A tree-only git archive otherwise stamps its files with the wall clock.
        with tempfile.TemporaryDirectory() as work:
            source = Path(work) / 'source.tar'
            run('git', 'archive', '-o', source, f'{revision}:server/{target}')
            with tarfile.open(source) as files:
                with (out / name).open('wb') as stream, gzip.GzipFile(fileobj=stream, mode='wb', mtime=0) as zipped:
                    with tarfile.open(fileobj=zipped, mode='w|') as archive:
                        for item in files:
                            item.mtime = 0
                            archive.addfile(item, files.extractfile(item) if item.isfile() else None)
        with tarfile.open(out / name) as package:
            package.getmember({'go': 'go.mod', 'python': 'requirements.txt',
                               'rust': 'Cargo.toml', 'php': 'composer.json'}[target])
    record = {'target': target, 'version': release, 'revision': revision, 'file': name,
              'sha256': hashlib.sha256((out / name).read_bytes()).hexdigest()}
    (out / 'package.json').write_text(json.dumps(record, indent=2) + '\n')


def collect(selected, product, revision, root, destination):
    packages = []
    for target in selected:
        path = root / target
        entry = json.loads((path / 'package.json').read_text())
        name = entry['file']
        if (entry['target'] != target or entry['version'] != package_version(target, product)
                or entry['revision'] != revision or Path(name).name != name or name == 'package.json'
                or (path / name).is_symlink() or name in [p['file'] for p in packages]
                or hashlib.sha256((path / name).read_bytes()).hexdigest() != entry['sha256']):
            raise ValueError(f'Invalid release artifact for {target}')
        packages.append(entry)
    destination.mkdir(exist_ok=True, parents=True)
    stale = set(destination.iterdir()) - {destination / entry['file'] for entry in packages} - {destination / 'base-packages.json'}
    if stale:
        raise ValueError('Use a clean distribution directory for a different selection or version')
    for entry in packages:
        shutil.copyfile(root / entry['target'] / entry['file'], destination / entry['file'])
    manifest = {'version': product, 'revision': revision, 'packages': packages}
    (destination / 'base-packages.json').write_text(json.dumps(manifest, indent=2) + '\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['plan', 'snapshot', 'set-version', 'build', 'collect', 'check-maven'])
    parser.add_argument('value', nargs='?')
    parser.add_argument('--output', type=Path, default=ROOT / 'build/distribution')
    args = parser.parse_args()
    if args.action == 'snapshot':
        cache_snapshot(args.value)
        return
    if args.action == 'set-version':
        if not args.value:
            parser.error('A release version is required')
        metadata(args.value)
    product = metadata()
    selected = targets(os.getenv('BASE_TARGETS'))
    if args.action == 'plan':
        print(json.dumps({'version': product, 'target': selected}))
    elif args.action == 'check-maven':
        revision = run('git', 'rev-parse', 'HEAD', capture=True).strip()
        print('published=' + str(maven_published(args.output, product, revision)).lower())
    elif args.action in ('build', 'collect'):
        revision = run('git', 'rev-parse', 'HEAD', capture=True).strip()
        root = ROOT / 'build/packages'
        if args.action == 'build':
            if args.value and args.value not in selected:
                parser.error('Build target is not in the selected Base matrix')
            for name in selected:
                if args.value is None or name == args.value:
                    stage(name, product, revision, root)
        else:
            collect(selected, product, revision, root, args.output.resolve())


if __name__ == '__main__':
    main()
