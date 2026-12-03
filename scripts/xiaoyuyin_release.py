"""Shared release metadata and validation for Xiaoyuyin."""
import hashlib
import json
from pathlib import Path
import re

COMPONENTS = ('web', 'node', 'media', 'windows')
COMMIT = re.compile(r'[0-9a-f]{40}')
VERSION = re.compile(r'(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)')
MANIFEST = 'voice-build-manifest.json'
FEED = 'downloads/windows/latest.yml'
SITE = Path('/www/wwwroot/voice.eliyork.com')
BACKUPS = Path('/www/backup/voice-deploy')
PUBLIC = 'https://voice.eliyork.com'


def read(path):
    return json.loads(path.read_text(encoding='utf-8'))


def write(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')


def sha(path):
    if not path.is_file():
        return None
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def version(value):
    if not isinstance(value, str) or not VERSION.fullmatch(value):
        raise RuntimeError('Expected a stable major.minor.patch version')
    return tuple(map(int, value.split('.')))


def feed_version(content):
    match = re.search(r'^version:\s*["\']?([0-9]+\.[0-9]+\.[0-9]+)["\']?\s*$', content, re.M)
    if not match:
        raise RuntimeError('Cannot determine Windows update feed version')
    return match[1]


def runtime_dependencies(package, lock):
    lock = json.loads(json.dumps(lock))
    lock.pop('version', None)
    lock['packages'][''].pop('version', None)
    runtime = {key: package[key] for key in (
        'engines', 'dependencies', 'optionalDependencies', 'peerDependencies', 'overrides', 'type', 'main',
    ) if key in package}
    return hashlib.sha256(json.dumps([runtime, lock], sort_keys=True).encode()).hexdigest()


def shared_build_dependencies(lock):
    # esbuild compiles the room/Piik JS and the browser resources embedded
    # during native client builds. Production-only dependencies do not.
    tools = {name: metadata for name, metadata in lock['packages'].items()
             if name == 'node_modules/esbuild' or name.startswith('node_modules/@esbuild/')}
    return hashlib.sha256(json.dumps(tools, sort_keys=True).encode()).hexdigest()


def hold_site_lock(site=SITE):
    import fcntl
    import os

    lock_path = site / '.voice-deploy.lock'
    inherited = os.environ.get('XIAOYUYIN_LOCK_FD')
    if inherited is not None:
        fd = int(inherited)
        if not os.path.samestat(os.fstat(fd), lock_path.stat()):
            raise RuntimeError('Inherited release lock belongs to a different file')
        stream = os.fdopen(os.dup(fd), 'a')
    else:
        stream = lock_path.open('a')
    try:
        fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        stream.close()
        raise RuntimeError('Another release process still holds the site lock') from None
    return stream
