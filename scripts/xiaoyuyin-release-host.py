#!/usr/bin/env python3
"""Linux side of the Xiaoyuyin release transaction. SSH output is allowlisted."""
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request

sys.dont_write_bytecode = True

from xiaoyuyin_release import BACKUPS, FEED, MANIFEST, PUBLIC, SITE, feed_version, hold_site_lock, read, runtime_dependencies, sha, shared_build_dependencies, version, write

PYTHON = sys.executable
SCRIPTS = Path(__file__).resolve().parent
BASELINE_FIELDS = ('manifestHash', 'feedHash', 'nodeBuild')
LOCK_FD = None
STAMP = re.compile(r'xiaoyuyin-release-[0-9T-]+-[a-f0-9]{8}')


def public(path):
    request = urllib.request.Request(PUBLIC + path, headers={'Cache-Control': 'no-cache'})
    with urllib.request.urlopen(request, timeout=15) as response:
        return response.read()


def version_floors():
    path = BACKUPS / 'xiaoyuyin-version-floors.json'
    floors = read(path) if path.is_file() else {}
    # Legacy Windows installers are already issued even if the feed was reverted.
    for installer in (SITE / FEED).parent.glob('*-Setup-*-x64.exe'):
        match = re.fullmatch(r'(?:EliYork-Voice|晓语音)-Setup-([0-9]+\.[0-9]+\.[0-9]+)-x64\.exe', installer.name)
        if match and version(match[1]) > version(floors.get('windows', '0.0.0')):
            floors['windows'] = match[1]
    return floors


def reserve_versions(plan):
    floors = version_floors()
    for name in plan.get('selected', []):
        candidate = plan['components'][name]['version']
        if name in floors and version(candidate) <= version(floors[name]):
            raise RuntimeError(f'{name} version was already reserved; replan with a higher version')
        floors[name] = candidate
    atomic_write(BACKUPS / 'xiaoyuyin-version-floors.json', floors)


def status():
    manifest = read(SITE / MANIFEST) if (SITE / MANIFEST).is_file() else {}
    health = json.loads(public('/healthz'))
    if health.get('ok') is not True or health.get('mediaReady') is not True:
        raise RuntimeError('Production media is unready')
    if manifest.get('revision') and health.get('build') != manifest['revision']:
        raise RuntimeError('Production Node build differs from the installed manifest')
    feed = SITE / FEED
    desktop = feed_version(feed.read_text(encoding='utf-8')) if feed.is_file() else None
    if desktop and public('/' + FEED) != feed.read_bytes():
        raise RuntimeError('Production Windows feed differs from public feed')
    for name, digest in manifest.get('files', {}).items():
        if name.startswith(('src/', 'integrations/piik/', 'downloads/windows/')) or name in {
            'package.json', 'package-lock.json', 'scripts/piik-production.config.cjs',
        }:
            if sha(SITE / name) != digest:
                raise RuntimeError(f'Production runtime SHA256 drift: {name}')
    public_fields = {'revision', 'frontendRevision', 'desktopVersion', 'piik', 'piikBuild', 'files',
                     'components', 'protocolEpoch', 'schemaVersion', 'product', 'sourceRef'}
    lock = read(SITE / 'package-lock.json')
    return {'manifest': {key: manifest[key] for key in public_fields if key in manifest},
            'manifestHash': sha(SITE / MANIFEST),
            'feedHash': sha(feed), 'windowsVersion': desktop, 'nodeBuild': health.get('build'),
            'versionFloors': version_floors(),
            'packageVersion': read(SITE / 'package.json')['version'],
            'dependencyLockHash': sha(SITE / 'package-lock.json'),
            'runtimeDependencies': runtime_dependencies(read(SITE / 'package.json'), lock),
            'sharedBuildDependencies': shared_build_dependencies(lock)}


def invoke(journal, script, *args, capture=False):
    with (journal / 'operations.log').open('ab') as log:
        if LOCK_FD is None:
            raise RuntimeError('Host deployment lock is required')
        result = subprocess.run([PYTHON, '-I', str(script), *map(str, args)], stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE if capture else log, stderr=log, check=False,
                                pass_fds=(LOCK_FD,), env={**os.environ, 'XIAOYUYIN_COORDINATED': '1',
                                                        'XIAOYUYIN_LOCK_FD': str(LOCK_FD)})
    if result.returncode:
        raise RuntimeError(f'{script.name} {args[0]} failed. See private operations.log')
    if capture:
        return result.stdout.decode().strip().splitlines()[-1]


def atomic_write(destination, value, *, mode=0o600):
    with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as stream:
        path = Path(stream.name)
        try:
            stream.write((json.dumps(value, indent=2, ensure_ascii=False) + '\n').encode('utf-8'))
            stream.flush()
            os.fsync(stream.fileno())
            stream.close()
            path.chmod(mode)
            path.replace(destination)
            if os.name == 'posix':
                directory = os.open(destination.parent, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
        finally:
            stream.close()
            path.unlink(missing_ok=True)


def rollback(journal, transaction, run, observe=None):
    errors = []
    current = transaction.pop('current', None)
    if current:
        # A lost process may have stopped between activation and recording success.
        transaction['activated'].append(current)
    pending = transaction['activated']
    transaction['status'] = 'rolling-back'
    atomic_write(journal / 'result.json', transaction)
    while pending:
        backup = Path(pending[-1])
        try:
            run(journal, backup / 'deploy.py', 'rollback', backup)
        except Exception as error:
            errors.append(str(error))
            break
        pending.pop()
        atomic_write(journal / 'result.json', transaction)
    if not errors and observe and transaction.get('baseline'):
        try:
            observed = observe()
            if any(observed[key] != transaction['baseline'][key] for key in BASELINE_FIELDS):
                raise RuntimeError('Restored runtime differs from the release baseline')
        except Exception:
            errors.append('Restored production state could not be verified')
    transaction['status'] = 'rollback-failed' if errors else 'rolled-back'
    transaction['rollbackErrors'] = errors
    atomic_write(journal / 'result.json', transaction)
    if errors:
        raise RuntimeError('Rollback failed. Inspect the private release journal')


def execute(journal, plan, *, run=invoke, observe=status, publish=None):
    baseline = observe()
    for key in BASELINE_FIELDS:
        if baseline[key] != plan['baseline'][key]:
            raise RuntimeError('Production changed after planning: ' + key)
    transaction = {'status': 'preparing', 'revision': plan['revision'],
                   'activated': [], 'components': plan['components'],
                   'baseline': {key: baseline[key] for key in BASELINE_FIELDS}}
    source_ref = journal / 'source-ref.json'
    if source_ref.is_file():
        transaction['sourceRef'] = read(source_ref)
    atomic_write(journal / 'result.json', transaction)

    def prepare(kind, script, files):
        backup = BACKUPS / f'{kind}-{time.time_ns()}'
        backup.mkdir(mode=0o700)
        for name in files:
            source = journal / name
            if source.is_dir():
                shutil.copytree(source, backup / name)
            else:
                shutil.copy2(source, backup / name)
        shutil.copy2(SCRIPTS / script, backup / 'deploy.py')
        shutil.copy2(SCRIPTS / 'xiaoyuyin_release.py', backup / 'xiaoyuyin_release.py')
        run(journal, backup / 'deploy.py', 'prepare', backup)
        return backup

    try:
        server = windows = None
        if plan['strategy'] == 'full':
            if sha(journal / 'gateway-test.mjs') != plan['gatewayHash']:
                raise RuntimeError('Gateway acceptance suite SHA256 mismatch')
            server = Path(run(journal, SCRIPTS / 'deploy-server.py', 'backup', capture=True))
            shutil.copy2(journal / 'gateway-test.mjs', server / 'gateway-test.mjs')
            run(journal, server / 'deploy.py', 'prepare', server, journal / 'server.tar.gz', plan['serverHash'])
            candidate = read(server / 'candidate' / 'manifest.json')
            if candidate['revision'] != plan['revision'] or candidate.get('dirty') is not False or candidate.get('kind') != 'release':
                raise RuntimeError('Server candidate source differs from the release plan')
        elif plan['strategy'] == 'delta':
            if read(journal / 'plan.json')['revision'] != plan['revision']:
                raise RuntimeError('Web candidate source differs from the release plan')
            server = prepare('xiaoyuyin-web', 'deploy-web-update.py', ('plan.json', 'patch.tar.gz'))
        if plan['windows']:
            desktop = read(journal / 'desktop-plan.json')
            if desktop['revision'] != plan['revision'] or desktop['version'] != plan['components']['windows']['version']:
                raise RuntimeError('Windows candidate source or version differs from the release plan')
            backup = BACKUPS / f'xiaoyuyin-windows-{time.time_ns()}'
            backup.mkdir(mode=0o700)
            shutil.copy2(journal / 'desktop-plan.json', backup / 'plan.json')
            shutil.copytree(journal / 'after', backup / 'after')
            shutil.copy2(SCRIPTS / 'deploy-desktop-update.py', backup / 'deploy.py')
            shutil.copy2(SCRIPTS / 'xiaoyuyin_release.py', backup / 'xiaoyuyin_release.py')
            run(journal, backup / 'deploy.py', 'prepare', backup)
            windows = backup
        refreshed = observe()
        for key in BASELINE_FIELDS:
            if refreshed[key] != baseline[key]:
                raise RuntimeError('Production changed during candidate preflight: ' + key)
        if plan.get('selected'):
            reserve_versions(plan)
        for backup in filter(None, (server, windows)):
            transaction['current'] = str(backup)
            transaction['status'] = 'activating'
            atomic_write(journal / 'result.json', transaction)
            run(journal, backup / 'deploy.py', 'activate', backup)
            transaction['activated'].append(transaction.pop('current'))
            atomic_write(journal / 'result.json', transaction)
        if publish:
            publish()
        else:
            status()
            installed = read(SITE / MANIFEST)
            installed['product'] = 'xiaoyuyin'
            installed['schemaVersion'] = 2
            installed['releaseJournal'] = str(journal)
            installed['sourceRef'] = transaction.get('sourceRef')
            installed['protocolEpoch'] = plan['protocolEpoch']
            installed['components'] = plan['components']
            installed['files'] = {**plan['retainedDownloads'], **installed['files']}
            atomic_write(SITE / MANIFEST, installed, mode=0o644)
            verified = status()
            if verified['manifest']['components'] != plan['components']:
                raise RuntimeError('Component manifest readback failed')
            expected_windows = plan['components']['windows']['version']
            if verified['windowsVersion'] != expected_windows:
                raise RuntimeError('Windows feed version readback failed')
        transaction['installedManifestHash'] = sha(SITE / MANIFEST)
        transaction['installedFeedHash'] = sha(SITE / FEED)
        transaction['status'] = 'deployed'
        atomic_write(journal / 'result.json', transaction)
        return transaction
    except Exception:
        # A helper can fail before, during, or after its own recovery.
        rollback(journal, transaction, run, observe if transaction.get('current') or transaction['activated'] else None)
        raise


def main():
    global LOCK_FD
    if not __debug__:
        raise RuntimeError('Python assertions must be enabled')
    os.umask(0o077)
    BACKUPS.mkdir(mode=0o700, exist_ok=True)
    action, location = sys.argv[1:]
    journal = Path(location).resolve(strict=True)
    if journal.parent != BACKUPS or not STAMP.fullmatch(journal.name):
        raise RuntimeError('Invalid release journal')
    if action == 'inspect':
        receipt = journal / 'result.json'
        print(json.dumps(read(receipt) if receipt.is_file() else {'status': 'not-started'}))
        return
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    with hold_site_lock(SITE) as lock:
        LOCK_FD = lock.fileno()
        if action == 'status':
            print(json.dumps(status()))
        elif action == 'apply' and not (journal / 'result.json').exists():
            for other in BACKUPS.glob('xiaoyuyin-release-*/result.json'):
                if read(other)['status'] in {'activating', 'rolling-back', 'rollback-failed'}:
                    raise RuntimeError('A prior release requires recovery: ' + other.parent.name)
            plan = read(journal / 'release.json')
            source = read(journal / 'source-ref.json')
            if source['revision'] != plan['revision'] or source['branch'] != 'master' or source['tag'] != journal.name:
                raise RuntimeError('Published Git revision differs from the candidate')
            print(json.dumps(execute(journal, plan)))
        elif action == 'rollback':
            transaction = read(journal / 'result.json')
            if transaction['status'] == 'preparing':
                transaction['status'] = 'interrupted-before-switch'
                atomic_write(journal / 'result.json', transaction)
                print(json.dumps(transaction))
                return
            if transaction['status'] not in {'activating', 'deployed', 'rolling-back', 'rollback-failed'}:
                raise RuntimeError('This release has no active rollback')
            if transaction['status'] == 'deployed':
                installed = read(SITE / MANIFEST)
                if (installed.get('releaseJournal') != str(journal)
                        or sha(SITE / MANIFEST) != transaction.get('installedManifestHash', sha(SITE / MANIFEST))
                        or sha(SITE / FEED) != transaction.get('installedFeedHash', sha(SITE / FEED))):
                    raise RuntimeError('Production changed after this release')
            rollback(journal, transaction, invoke, status)
            print(json.dumps(transaction))
        else:
            raise RuntimeError('Unsupported action or release already attempted')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        sys.exit(str(error) if isinstance(error, RuntimeError) else 'Release operation failed. Check private host logs')
