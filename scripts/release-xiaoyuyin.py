#!/usr/bin/env python3
"""Plan, build and deploy the affected Xiaoyuyin components."""
import argparse
import json
import os
from pathlib import Path, PurePosixPath
import re
import base64
import hashlib
import shlex
import shutil
import subprocess
import sys
import tarfile
import time
import uuid

sys.dont_write_bytecode = True

from release_stages import Stages, local_lock, prepare, digest, atomic, scratch, maintain
from xiaoyuyin_release import COMMIT, COMPONENTS, read, runtime_dependencies, sha, shared_build_dependencies, version, write

BACKUPS = PurePosixPath('/www/backup/voice-deploy')
ROOT = Path(__file__).resolve().parent.parent
NPM = shutil.which('npm.cmd' if os.name == 'nt' else 'npm') or 'npm'
SCRIPTS = ('xiaoyuyin-release-host.py', 'xiaoyuyin_release.py', 'deploy-server.py',
           'deploy-web-update.py', 'deploy-desktop-update.py')
GENERATED = {'src/views/js/room/startup-assets.json', 'src/views/js/room/startup.runtime.min.js',
             'src/views/js/room/startup.mainScript.min.js', 'src/views/styles/startup.min.css'}
SFU_INPUTS = {'scripts/build-sfu-client.mjs', 'scripts/sfu-client-entry.js'}
BRAND_INPUTS = {'scripts/build-brand-icons.cjs', 'src/views/assets/brand/voice.svg'}
RNNOISE_INPUT = 'scripts/build-rnnoise-v2.mjs'
BROWSER = {'integrations/piik/.build/client.js', 'integrations/piik/.build/third-party-web.txt'}


def git(root, *args):
    return subprocess.check_output(['git', *args], cwd=root, encoding='utf-8').rstrip('\n')


def clean(root):
    return not git(root, 'status', '--porcelain', '--untracked-files=all')


def owners(path):
    if path in {'LICENSE', 'integrations/piik/source.json', 'integrations/piik/LICENSE-Piik.txt',
                'scripts/build-piik.mjs', 'scripts/piik-share-overlay.mjs',
                'scripts/piik-client-overlay.mjs', 'scripts/piik-build-provenance.mjs'}:
        return set(COMPONENTS)
    if path in {'package.json', 'package-lock.json'}:
        return {'web', 'node', 'media'}
    if path in {'.env.example', 'docs/RELEASE.md', 'scripts/package-server.mjs'}:
        return {'media'}
    if path == '.npmrc':
        return set(COMPONENTS)
    if path == 'scripts/piik-go-overlay.mjs':
        return {'media', 'windows'}
    if path == 'src/utils/RoomAssets.js':
        return {'web', 'node'}
    if path in BRAND_INPUTS:
        return {'web', 'windows'}
    if path.startswith('src/views/') or path in SFU_INPUTS | {RNNOISE_INPUT, 'scripts/build-room-assets.mjs'}:
        return {'web'}
    if path in {'src/utils/PiikMediaGateway.js'}:
        return {'node', 'web'}
    if path.startswith('src/'):
        return {'node', 'windows'} if path == 'src/utils/RotatingFileLog.cjs' else {'node'}
    if (path.startswith('desktop/windows/test-') or path == 'desktop/windows/.gitignore'
            or path.endswith('_test.go')):
        return set()
    if (path.startswith(('desktop/windows/', 'scripts/piik-native',
                         'scripts/piik-share/native', 'scripts/piik-share/mediaedge/', 'scripts/piik-av1-'))
            or path == 'scripts/piik-share/audio-applications.cpp'):
        return {'windows'}
    if (path.startswith('integrations/piik/') or path.startswith('scripts/piik-client')):
        return {'web'}
    if (path.startswith(('scripts/piik-go', 'scripts/piik-share/', 'scripts/piik-production'))
            or path in {'scripts/piik-media-log-filter.go', 'scripts/piik-build-provenance.mjs'}):
        return {'media'}
    return set()


def changed(root, base, target):
    if not isinstance(base, str) or not COMMIT.fullmatch(base):
        return None
    if subprocess.run(['git', 'cat-file', '-e', base + '^{commit}'], cwd=root,
                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode:
        return None
    return set(git(root, 'diff', '--no-renames', '--name-only', '-z', base, target).split('\0')) - {''}


def bump(previous, proposed=None):
    if proposed is not None and (previous is None or version(proposed) > version(previous)):
        return proposed
    major, minor, patch = version(previous)
    return f'{major}.{minor}.{patch + 1}'


def plan_release(root, target, baseline, scope):
    manifest = baseline['manifest']
    installed = manifest.get('components') or {}
    previous = {name: installed.get(name, {'revision': None, 'version': None, 'source': 'legacy-unverified'}) for name in COMPONENTS}
    if previous['windows']['version'] not in (None, baseline['windowsVersion']):
        raise RuntimeError('Windows component manifest and feed disagree')
    previous['windows'] = {**previous['windows'], 'version': baseline['windowsVersion']}
    epoch = read(root / 'scripts/release-compatibility.json')['protocolEpoch']
    prior_epoch = manifest.get('protocolEpoch', 1)
    if epoch != prior_epoch:
        raise RuntimeError('Protocol epoch changed. Confirm compatibility and use a separate migration plan')
    package_version = read(root / 'package.json')['version']
    lock = read(root / 'package-lock.json')
    dependency_change = runtime_dependencies(read(root / 'package.json'), lock) != baseline['runtimeDependencies']
    shared_tool_change = (baseline.get('sharedBuildDependencies') not in (None, shared_build_dependencies(lock))
                          or dependency_change and 'sharedBuildDependencies' not in baseline)
    paths = set(git(root, 'ls-files', '-z').split('\0')) - {''}
    runtime = paths | set(manifest.get('files', {}))
    differences = {}
    shared = {'integrations/piik/source.json', 'integrations/piik/LICENSE-Piik.txt',
              'scripts/piik-share-overlay.mjs', 'scripts/build-piik.mjs', 'scripts/piik-client-overlay.mjs',
              'scripts/piik-build-provenance.mjs', 'LICENSE', 'src/utils/RoomAssets.js', '.npmrc'}
    legacy_shared = set()
    if manifest and not installed:
        production_inputs = manifest.get('piikBuild', {}).get('inputs', {})
        for path in shared:
            if path in production_inputs and sha(root / path) != production_inputs[path]:
                legacy_shared.add(path)
        if (root / 'integrations/piik/source.json').is_file() and read(root / 'integrations/piik/source.json') != manifest.get('piik'):
            legacy_shared.add('integrations/piik/source.json')
    for component in COMPONENTS:
        base = previous[component]['revision']
        diff = changed(root, base, target)
        if base and diff is None:
            raise RuntimeError(f'Installed {component} source is missing from local Git history; fetch master before planning')
        if diff is not None and subprocess.run(
                ['git', 'merge-base', '--is-ancestor', base, target], cwd=root).returncode:
            raise RuntimeError(f'Target is not descended from installed {component} source; release a revert commit instead')
        if diff is None:
            # Legacy web/Node manifests have hashes, but their top-level revision
            # can name a delta that touched a different component.
            if component in {'web', 'node'} and manifest:
                files = manifest['files']
                diff = {path for path in runtime if path.startswith('src/') and path not in GENERATED
                        and sha(root / path) != files.get(path)}
                if component == 'web':
                    diff |= {path for path in paths if path.startswith('integrations/piik/') and path.endswith('.ts')}
            else:
                diff = {path for path in paths if component in owners(path)}
        diff = (diff | legacy_shared) - {'package.json', 'package-lock.json'}
        if dependency_change:
            diff.add('package-lock.json')
        if component in {'web', 'node', 'media'} and version(package_version) > version(baseline['packageVersion']):
            diff.add('package.json')
        differences[component] = sorted(path for path in diff if component in owners(path))
    selected = {name for name, paths in differences.items() if paths}
    if shared_tool_change:
        selected.add('windows')
    if scope != 'auto':
        requested = {'web': {'web'}, 'node': {'node'}, 'server': {'web', 'node', 'media'},
                     'windows': {'windows'}}[scope]
        selected &= requested
    needs_full = False
    while selected:
        initial = selected.copy()
        for name in initial:
            for path in differences[name]:
                if path != 'package.json':
                    selected.update(owners(path))
        if shared_tool_change and (dependency_change or 'windows' in selected):
            selected.update(COMPONENTS)
        needs_full = ('media' in selected or not manifest
                      or bool(selected & {'node', 'web'} and any(
                          {'package.json', 'package-lock.json', '.npmrc'}.intersection(differences[name])
                          for name in selected & {'node', 'web'})))
        if needs_full:
            selected.update({'web', 'node', 'media'})
        if selected == initial:
            break
    versions = dict(previous)
    for name in selected:
        package = 'desktop/windows/package.json' if name == 'windows' else 'package.json'
        proposed = read(root / package)['version']
        current = previous[name]['version'] or (baseline.get('packageVersion') if name != 'windows' else None)
        floors = [value for value in (current, baseline.get('versionFloors', {}).get(name)) if value]
        floor = max(floors, key=version) if floors else None
        versions[name] = {'revision': target, 'version': bump(floor, proposed), 'source': 'git'}
    return {'revision': target, 'protocolEpoch': epoch, 'components': versions,
            'strategy': 'full' if needs_full else 'delta' if selected & {'web', 'node'} else 'none',
            'windows': 'windows' in selected, 'selected': sorted(selected),
            'dependencyLockHash': baseline['dependencyLockHash'],
            'changes': differences, 'baseline': {key: baseline[key] for key in ('manifestHash', 'feedHash', 'nodeBuild')},
            'retainedDownloads': {p: h for p, h in manifest.get('files', {}).items() if p.startswith('downloads/windows/')}}


def command(root, *args):
    subprocess.run(args, cwd=root, check=True)


def set_windows_version(root, value):
    command(root / 'desktop/windows', NPM, 'version', value, '--no-git-tag-version', '--allow-same-version')


def delta(root, output, plan, manifest, derived=None):
    before = manifest['files']
    selected = set(plan['selected'])
    candidates = set(git(root, 'ls-files', '-z', '--', 'src').split('\0')) | {
        p for p in before if p.startswith('src/')}
    candidates.discard('')
    changed_paths = {path for component in selected for path in plan['changes'][component]}
    candidates &= changed_paths
    if 'web' in selected:
        candidates |= GENERATED
        if any(p.startswith(('integrations/piik/', 'scripts/piik-client')) for p in plan['changes']['web']):
            candidates |= BROWSER
    def source(name):
        return derived / Path(name).relative_to('src/views') if derived and name in GENERATED else root / name

    files = {}
    for name in sorted(candidates):
        digest = sha(source(name))
        if before.get(name) != digest:
            files[name] = {'old': before.get(name), 'new': digest}
    if not files:
        return False
    archive = output / 'patch.tar.gz'
    with tarfile.open(archive, 'w:gz') as tar:
        for name, hashes in files.items():
            if hashes['new'] is not None:
                tar.add(source(name), arcname=name)
    plan_path = output / 'plan.json'
    if not clean(root) or git(root,'rev-parse','HEAD') != plan['revision']:
        raise RuntimeError('Delta packaging requires the planned clean checkout')
    # The patch and its hashes come from the same generated views. Verify the TAR
    # before stamping instead of compiling the room assets a second time.
    with tarfile.open(archive) as tar:
        expected = {path: entry['new'] for path,entry in files.items() if entry['new']}
        if (sorted(tar.getnames()) != sorted(expected) or any(
                hashlib.file_digest(tar.extractfile(path),'sha256').hexdigest() != value for path,value in expected.items())):
            raise RuntimeError('Delta archive inventory or SHA256 mismatch')
    write(plan_path, {'kind':'release','dirty':False,'revision':plan['revision'],
                      'beforeManifestHash':plan['baseline']['manifestHash'],'archiveHash':sha(archive),
                      'dependencyLockHash':plan['dependencyLockHash'],'piik':manifest['piik'],'files':files,
                      'generatedRoomAssets':sorted(GENERATED & files.keys()) if derived else []})
    return True


def verify_generated(root, label, *generator):
    command(root, *generator)
    if not clean(root):
        raise RuntimeError(f'Commit regenerated {label} before release')


def build(root, output, plan, baseline, stages, upstream):
    if not clean(root) or git(root, 'rev-parse', 'HEAD') != plan['revision']:
        raise RuntimeError('Formal build requires the planned clean Git checkout')
    selected = set(plan['selected'])
    desktop = root / 'desktop/windows'
    full = plan['strategy'] == 'full'
    if plan['windows'] and read(desktop / 'package.json')['version'] != plan['components']['windows']['version']:
        raise RuntimeError('Windows version was not committed before the build')
    compiled = root / 'integrations/piik/.build'
    source = git(root, 'ls-tree', '-rz', 'HEAD').split('\0')
    blobs = {line.split('\t', 1)[1]: line.split('\t', 1)[0] for line in source if line}
    schema = sha(Path(__file__))
    installed = {}
    def run(name, cwd, argv, inputs, outputs=(), after=None):
        def execute(log):
            subprocess.run(argv, cwd=cwd, stdout=log, stderr=subprocess.STDOUT, check=True)
            if after:
                after(log)
        return stages.run(name, [schema, str(cwd), list(map(str,argv)), inputs], outputs, execute)

    def install(name, cwd, extra=(), after=None):
        package = read(cwd/'package.json')
        lock = read(cwd/'package-lock.json')
        for metadata in (package, lock, lock.get('packages',{}).get('',{})):
            metadata.pop('version',None)
        manifests = [package,lock,sha(cwd/'.npmrc'),sha(root/'.npmrc')]
        installed[name] = run(name, cwd, [NPM,'ci','--no-audit','--no-fund',*extra],
                              manifests,[cwd/'node_modules'],after)

    if 'web' in selected or plan['windows']:
        install('dependencies', root, ['--ignore-scripts'])
    if plan['windows'] or BRAND_INPUTS.intersection(plan['changes']['web']) and 'web' in selected:
        def electron(log):
            subprocess.run(['node','node_modules/electron/install.js'],cwd=desktop,check=True,stdout=log,stderr=subprocess.STDOUT)
            if not (desktop/'node_modules/electron/dist/electron.exe').is_file():
                raise RuntimeError('Electron install did not produce the pinned binary')
        install('electron',desktop,after=electron)
    if upstream:
        install('piik-dependencies',upstream,['--ignore-scripts'])
    piik_inputs = {p: h for p, h in blobs.items()
                   if p.startswith(('integrations/piik/', 'scripts/piik-', 'scripts/build-piik'))}
    web_outputs = ['client.js', 'protocol.mjs', 'LICENSE-Piik.txt', 'third-party-web.txt']
    artifacts = {}

    def piik(name, flags, outputs):
        inputs = piik_inputs
        if name == 'piik-web':
            inputs = {p: h for p, h in piik_inputs.items() if p.startswith('integrations/piik/')
                      or p in {'scripts/piik-client-overlay.mjs', 'scripts/build-piik.mjs'}}
        elif name == 'piik-native':
            inputs = {p: h for p, h in piik_inputs.items() if not p.endswith('.ts')}
        dependencies = {k: v for k, v in installed.items() if k != 'electron'}
        web = artifacts.get('piik-web') if name == 'piik-linux' else None
        artifacts[name] = run(name, root, ['node', 'scripts/build-piik.mjs', '--prepared-dependencies', *flags],
                              [inputs, dependencies, web], [compiled/p for p in outputs])

    if 'web' in selected:
        web_changes = set(plan['changes']['web'])
        if SFU_INPUTS & web_changes or 'package-lock.json' in web_changes:
            verify_generated(root, 'SFU browser assets and notices', NPM, 'run', 'build:sfu')
        if RNNOISE_INPUT in web_changes:
            verify_generated(root, 'RNNoise browser asset', 'node', RNNOISE_INPUT)
        if BRAND_INPUTS & web_changes:
            electron = desktop / 'node_modules/electron/dist/electron.exe'
            verify_generated(root, 'browser and Windows icons', str(electron), 'scripts/build-brand-icons.cjs')
    if full or ('web' in selected and any(p.startswith(('integrations/piik/', 'scripts/piik-client'))
                                            for p in plan['changes']['web'])):
        piik('piik-web',['--web-only'],web_outputs)
    if full:
        # Native packaging populates this ignored upstream embed directory. The Linux
        # server historically uses the pinned checkout's empty web UI.
        command(upstream, 'git','clean','-fdX','--','internal/server/webassets/dist')
        piik('piik-linux',['--prepared-web','--linux-server'],['production'])
        archive = compiled/'release-server.tar.gz'
        def collect(log):
            with open(log.name,'rb') as stream:
                built = Path(stream.read().decode(errors='replace').splitlines()[-1])
            if built.parent != compiled or not built.name.startswith('xiaoyuyin-server-'):
                raise RuntimeError('Unexpected archive output')
            built.replace(archive)
        run('package-server',root,[NPM,'run','package:server','--','--release'],
            [plan['revision'],installed,artifacts],[archive],collect)
        path = output / 'server.tar.gz'
        shutil.copy2(archive, path)
        plan['serverHash'] = sha(path)
        for name in ('web', 'node', 'media'):
            plan['components'][name]['artifactSha256'] = plan['serverHash']
    elif plan['strategy'] == 'delta':
        patch_dir = stages.cache.parent/'delta'/digest([plan,baseline['manifestHash']])
        patch_dir.mkdir(parents=True,exist_ok=True)
        def make_patch(log):
            with scratch(stages.cache.parent/'tmp') as temporary:
                views = None
                if 'web' in selected:
                    views = Path(temporary) / 'views'
                    shutil.copytree(root / 'src/views', views)
                    command(root, NPM, 'run', 'build:web', '--', str(views))
                if not delta(root, patch_dir, plan, baseline['manifest'], views):
                    raise RuntimeError('No runtime bytes changed in the selected differential release')
        patch_files = [patch_dir/'patch.tar.gz',patch_dir/'plan.json']
        stages.run('package-delta',[schema,plan,installed,artifacts],patch_files,make_patch)
        for file in patch_files:
            shutil.copy2(file,output/file.name)
        files = read(output / 'plan.json')['files']
        for name in ('web', 'node'):
            if not any(name in owners(path) for path in files):
                plan['components'][name] = baseline['manifest'].get('components', {}).get(
                    name, {'version': None, 'revision': None})
            elif name in selected:
                plan['components'][name]['artifactSha256'] = sha(output / 'patch.tar.gz')
    if plan['windows']:
        piik('piik-native',['--prepared-web','--app-only','--native'],
             ['piik-app.exe','runtime/native/piik-capture.exe','THIRD-PARTY-NOTICES.txt','LICENSE-Piik.txt'])
        marker = desktop/'.build/latest-build.json'
        def package_paths():
            if not marker.is_file():
                return [marker]
            meta = read(marker)
            return [marker,Path(meta['zip']),Path(meta['output'])/'distribution',Path(meta['unpacked'])]
        run('package-windows',desktop,[NPM,'run','package','--','--release'],
            [plan['revision'],installed,artifacts],package_paths)
        artifact = read(desktop / '.build/latest-build.json')
        distribution = Path(artifact['output']) / 'distribution'
        metadata = read(distribution / 'build.json')
        value = plan['components']['windows']['version']
        if metadata['revision'] != plan['revision'] or metadata['version'] != value:
            raise RuntimeError('Windows artifact provenance mismatch')
        if sha(Path(artifact['zip'])) != artifact['sha256']:
            raise RuntimeError('Windows archive SHA256 changed')
        files = {}
        for name, expected_hash in metadata['files'].items():
            if sha(distribution / name) != expected_hash:
                raise RuntimeError('Windows artifact SHA256 changed: ' + name)
            if name == 'latest.yml' or name.endswith(('.exe', '.exe.blockmap')):
                relative = 'downloads/windows/' + name
                destination = output / 'after' / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(distribution / name, destination)
                files[relative] = expected_hash
        installer, = (Path(name).name for name in files if name.endswith('.exe'))
        plan['components']['windows']['artifactSha256'] = artifact['sha256']
        write(output / 'desktop-plan.json', {'kind': 'release', 'dirty': False,
              'revision': plan['revision'], 'version': value, 'installer': installer,
              'files': files, 'beforeFeedHash': baseline['feedHash']})
        shutil.copy2(artifact['zip'], output.parent / Path(artifact['zip']).name)
    if not clean(root) or git(root, 'rev-parse', 'HEAD') != plan['revision']:
        raise RuntimeError('Git checkout changed during build')
    write(output / 'release.json', plan)


def ssh(host, *args, stdin=None):
    if not re.fullmatch(r'[\w.@-]+', host) or host.startswith('-'):
        raise RuntimeError('Use a configured SSH host alias or user@host')
    result = subprocess.run(['ssh', '-o', 'BatchMode=yes', host, shlex.join(map(str, args))],
                            input=stdin, capture_output=True, timeout=1800)
    if result.returncode:
        message = result.stderr.decode(errors='replace').strip()
        raise RuntimeError(f'SSH operation failed ({result.returncode}). {message[-600:]}')
    return result.stdout.decode()


def upload(host, source, destination):
    command(ROOT, 'scp', '-q', '-o', 'BatchMode=yes', '-r',
            *map(str, sorted(source.iterdir())), f'{host}:{destination}/')


def live_baseline(host):
    # Run the checkout's read-only status code without creating an upload journal.
    def source(name):
        return base64.b64encode((ROOT/'scripts'/name).read_bytes()).decode('ascii')
    program = f"""import sys, types, base64
sys.dont_write_bytecode = True
shared = types.ModuleType('xiaoyuyin_release')
sys.modules[shared.__name__] = shared
exec(base64.b64decode('{source(SCRIPTS[1])}'), shared.__dict__)
host = {{'__name__':'release_status','__file__':'/dev/null'}}
exec(base64.b64decode('{source(SCRIPTS[0])}'),host)
with shared.hold_site_lock():
    for receipt in shared.BACKUPS.glob('xiaoyuyin-release-*/result.json'):
        if shared.read(receipt)['status'] in ('preparing','activating','rolling-back','rollback-failed'):
            sys.exit('Inspect prior transaction before release: ' + receipt.parent.name)
    print(shared.json.dumps(host['status']()))
"""
    return json.loads(ssh(host,'python3','-I','-',stdin=program.encode()))


def read_host(host, journal, *args):
    return json.loads(ssh(host, 'python3', journal / SCRIPTS[0], *args))


def release_ref(root, target, tag):
    if git(root, 'symbolic-ref', '--short', 'HEAD') != 'master' or git(root, 'rev-parse', 'HEAD') != target:
        raise RuntimeError('Production release requires the exact built commit on local master')
    if not clean(root):
        raise RuntimeError('Production release requires a clean master checkout')
    remote = git(root, 'config', '--get', 'branch.master.remote')
    if remote not in git(root, 'remote').splitlines() or git(root, 'config', '--get', 'branch.master.merge') != 'refs/heads/master':
        raise RuntimeError('Local master must track master on the repository release remote')
    master_ref = 'refs/heads/master'
    tag_ref = 'refs/tags/' + tag
    command(root, 'git', 'tag', '-a', tag, target, '-m', f'Xiaoyuyin release candidate {tag}')
    command(root, 'git', 'push', '--atomic', remote, f'{target}:{master_ref}', f'{tag_ref}:{tag_ref}')
    observed = set(git(root, 'ls-remote', remote, master_ref, tag_ref + '^{}').splitlines())
    if observed != {f'{target}\t{master_ref}', f'{target}\t{tag_ref}^{{}}'}:
        raise RuntimeError('Remote master and release Tag must identify the exact built commit')
    return {'remote': remote, 'branch': 'master', 'tag': tag, 'revision': target}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('plan', 'build', 'deploy', 'inspect', 'rollback'))
    parser.add_argument('--scope', choices=('auto', 'web', 'node', 'server', 'windows'), default='auto')
    parser.add_argument('--host', default=os.getenv('XIAOYUYIN_SSH_HOST', 'eliyork-site-admin'))
    parser.add_argument('--baseline', type=Path, help='Offline status JSON for planning or local builds')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--journal', help='Remote release directory for inspect or rollback')
    parser.add_argument('--commit-path', action='append', default=[],
                        help='Explicit repository-relative file to include in the release commit')
    parser.add_argument('--commit-message')
    parser.add_argument('--commit-windows-version', action='store_true',
                        help='Commit only the automatic Windows version bump on the current branch')
    args = parser.parse_args()
    if not args.host and (args.action in ('deploy', 'inspect', 'rollback') or not args.baseline):
        parser.error('Set XIAOYUYIN_SSH_HOST / --host or provide an offline --baseline')
    if args.action in ('inspect', 'rollback'):
        if not args.journal or not re.fullmatch(r'xiaoyuyin-release-[0-9T-]+-[a-f0-9]{8}', args.journal):
            parser.error('A valid --journal name is required')
        print(read_host(args.host, BACKUPS / args.journal, args.action, BACKUPS / args.journal))
        return
    if args.action == 'deploy' and args.baseline:
        parser.error('Deployment requires a live production baseline')
    if args.action == 'deploy' and git(ROOT, 'symbolic-ref', '--short', 'HEAD') != 'master':
        parser.error('Production deploy requires local master')
    stamp = time.strftime('%Y%m%dT%H%M%S', time.gmtime()) + '-' + uuid.uuid4().hex[:8]
    journal = BACKUPS / ('xiaoyuyin-release-' + stamp)
    baseline = read(args.baseline.resolve()) if args.baseline else live_baseline(args.host)
    if args.commit_path or args.commit_message:
        if args.action != 'deploy' or not args.commit_path or not args.commit_message:
            parser.error('A release commit requires deploy, explicit --commit-path files and --commit-message')
        dirty = set(git(ROOT, 'diff', '--no-renames', '--name-only', '-z', 'HEAD').split('\0'))
        dirty |= set(git(ROOT, 'ls-files', '--others', '--exclude-standard', '-z').split('\0'))
        if set(args.commit_path) != dirty - {''} or any(
            Path(path).is_absolute() or '..' in Path(path).parts or path.startswith(':') for path in args.commit_path
        ):
            raise RuntimeError('Explicit commit paths must match all changed files exactly')
        command(ROOT, 'git', '--literal-pathspecs', 'add', '--', *args.commit_path)
        command(ROOT, 'git', 'commit', '-m', args.commit_message)
    target = git(ROOT, 'rev-parse', 'HEAD')
    if not clean(ROOT):
        raise RuntimeError('Commit the intended release changes before using the formal release workflow')
    plan = plan_release(ROOT, target, baseline, args.scope)
    if args.action == 'plan' or not plan['selected']:
        if args.action == 'plan':
            print(json.dumps({'production': baseline, 'plan': plan}, indent=2, ensure_ascii=False))
        else:
            print(f'{target[:12]}: no affected components')
        return
    if plan['windows'] and read(ROOT / 'desktop/windows/package.json')['version'] != plan['components']['windows']['version']:
        if not (args.commit_windows_version or args.action == 'deploy'):
            raise RuntimeError('Re-run with --commit-windows-version to commit the automatic Windows version bump')
        history = read(ROOT/'desktop/windows/release-history.json')
        if not history or history[0].get('version') != plan['components']['windows']['version'] or not history[0].get('notes','').strip():
            raise RuntimeError('Review and commit release notes for '+plan['components']['windows']['version'])
        set_windows_version(ROOT, plan['components']['windows']['version'])
        command(ROOT, 'git', 'commit', '-m', 'release: bump Xiaoyuyin Windows version',
                '--', 'desktop/windows/package.json', 'desktop/windows/package-lock.json')
        target = git(ROOT, 'rev-parse', 'HEAD')
        plan = plan_release(ROOT, target, baseline, args.scope)
    store = Path(os.getenv('XIAOYUYIN_RELEASE_HOME', 'C:/xyrel')).resolve()
    directory = (args.output or store/'runs').resolve()
    record = store/'runs'/journal.name
    record.mkdir(parents=True)
    output = directory/journal.name/'payload'
    output.mkdir(parents=True)
    stages = Stages(store, record)
    atomic(record/'baseline.json',baseline)
    atomic(record/'planned.json',plan)
    print(f'Xiaoyuyin release files: {output}', flush=True)
    with local_lock(store):
        source = store/'w'
        (store/'tmp').mkdir(exist_ok=True)
        maintain(store)
        os.environ.update(TEMP=str(store/'tmp'), TMP=str(store/'tmp'))
        if not source.exists():
            command(ROOT,'git','-c','core.longpaths=true','worktree','add','--detach',str(source),target)
        elif (git(source,'rev-parse','--path-format=absolute','--git-common-dir') !=
              git(ROOT,'rev-parse','--path-format=absolute','--git-common-dir') or not clean(source)):
            raise RuntimeError(f'Unexpected repository or local changes in {source}')
        elif git(source,'rev-parse','HEAD') != target:
            command(source,'git','-c','core.longpaths=true','checkout','--detach',target)
        stages.event('preflight','running')
        try:
            upstream = prepare(source, ROOT, store, plan, stages)
        except Exception as error:
            stages.event('preflight','failed', reason=str(error))
            raise RuntimeError(f'Preflight failed: {error}. Correct the dependency and retry. Journal: {record}') from error
        stages.event('preflight','passed')
        build(source, output, plan, baseline, stages, upstream)
        for name in SCRIPTS:
            shutil.copy2(source/'scripts'/name,output/name)
        stages.event('build','verified')
    if args.action == 'deploy':
        stages.event('upload','running')
        ssh(args.host,'mkdir','-m','700',journal)
        upload(args.host, output, journal)
        stages.event('upload','passed')
        source_ref = release_ref(ROOT, target, journal.name)
        write(output / 'source-ref.json', source_ref)
        command(ROOT, 'scp', '-q', '-o', 'BatchMode=yes', str(output / 'source-ref.json'),
                f'{args.host}:{journal}/source-ref.json')
        stages.event('apply','running')
        try:
            receipt = read_host(args.host, journal, 'apply', journal)
        except (RuntimeError, subprocess.SubprocessError) as error:
            raise RuntimeError(f'{error}\nInspect the release before retrying: npm run release -- inspect --journal {journal.name}') from error
        atomic(record / 'result.json', receipt)
        stages.event('apply',receipt.get('status','returned'))
        print(json.dumps(receipt, indent=2, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, OSError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
