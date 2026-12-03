"""Local dispatch receipts. Only the private short checkout is reusable."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import time
import urllib.request
import re

from xiaoyuyin_release import read, sha, write


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def atomic(path, value):
    partial = path.with_suffix('.partial')
    write(partial, value)
    partial.replace(path)


def inventory(path):
    if path.is_symlink():
        return ['link', os.readlink(path)]
    if path.is_file():
        return sha(path)
    if not path.is_dir():
        return None
    return digest({p.relative_to(path).as_posix(): inventory(p) for p in path.iterdir()})


@contextmanager
def local_lock(store):
    store.mkdir(parents=True, exist_ok=True)
    with (store / 'build.lock').open('a+b') as handle:
        handle.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            raise RuntimeError('Another local release owns ' + str(store)) from error
        yield


class Stages:
    def __init__(self, store, journal):
        self.cache = store / 'receipts'
        self.cache.mkdir(exist_ok=True)
        self.journal = journal
        self.inputs = {}
        self.common = {}
        self.logs = journal / 'logs'
        self.logs.mkdir(parents=True, exist_ok=True)

    def event(self, stage, status, **fields):
        entry = dict(stage=stage, status=status, time=time.time(), **fields)
        with (self.journal / 'stages.jsonl').open('a', encoding='utf8') as log:
            print(json.dumps(entry), file=log)
        print(f'{stage}: {status}', flush=True)

    def run(self, name, inputs, outputs, action):
        context = self.inputs
        if name in ('dependencies','electron','piik-dependencies','piik-web'):
            context = self.common
        key = digest([name, context, inputs])
        receipt = self.cache / (key + '.json')
        log = self.cache / (key + '.log')
        start = time.monotonic()
        if receipt.exists():
            try:
                old = read(receipt)
                paths = outputs() if callable(outputs) else outputs
                actual = {str(path): inventory(path) for path in paths}
                if (old['key'] == key and old['environment'] == context and old['inputs'] == inputs
                        and old['logHash'] and sha(log) == old['logHash']
                        and None not in actual.values() and actual == old['outputs']):
                    self.event(name, 'hit', key=key, seconds=time.monotonic()-start, log=str(log))
                    return digest([key,actual])
            except (KeyError, OSError, ValueError):
                pass
            receipt.unlink(missing_ok=True)
        self.event(name, 'running', key=key)
        current = self.logs / (name + '.log')
        try:
            with current.open('wb') as stream:
                action(stream)
            files = {str(p): inventory(p) for p in (outputs() if callable(outputs) else outputs)}
            if any(v is None for v in files.values()):
                raise RuntimeError('Missing expected output')
            shutil.copyfile(current, log)
            atomic(receipt, dict(key=key, inputs=inputs, environment=context,
                                 outputs=files, logHash=sha(log)))
        except Exception as error:
            self.event(name, 'failed', log=str(current))
            raise RuntimeError(f'{name} failed: {error}. See {current}. Fix and repeat the same command.') from error
        self.event(name, 'passed', key=key, seconds=time.monotonic()-start)
        return digest([key,files])


def required(path):
    if not path.is_file():
        raise RuntimeError(f'Missing release dependency: {path}')
    return path


def pin_file(url, expected, dest, seed=None):
    if sha(dest) != expected:
        temp = dest.with_suffix('.partial')
        if seed and sha(seed) == expected:
            shutil.copyfile(seed, temp)
        else:
            with urllib.request.urlopen(url, timeout=90) as response, temp.open('wb') as out:
                shutil.copyfileobj(response, out)
        if sha(temp) != expected:
            raise RuntimeError(f'Pinned dependency SHA256 mismatch: {dest.name}')
        temp.replace(dest)


def prepare(root, original, store, plan, stages):
    if shutil.disk_usage(store).free < (8 if plan['windows'] else 2)*1024**3:
        raise RuntimeError('Insufficient release disk space')
    if os.name != 'nt':
        raise RuntimeError('The release builder requires Windows')
    os.environ['npm_config_prefer_offline'] = 'true'
    tools = {'git': sha(required(Path(shutil.which('git') or 'git')))}
    if set(plan['selected']) != {'node'}:
        tools.update({name: sha(required(Path(shutil.which(name) or name))) for name in ('node','npm.cmd')})
        tools['npmVersion'] = subprocess.check_output(['npm.cmd','--version'],text=True).strip()
    # npm dispatches tools from PATH. Track build settings, excluding desktop session IDs.
    environment = {k:v for k,v in os.environ.items() if k.upper().startswith(
        ('NPM_', 'NODE_', 'PIIK_', 'GO', 'CGO', 'ELECTRON_', 'GIT_', 'VSCMD', 'WINDOWSSDK'))
        or k.upper() in ('PATH','TEMP','TMP','INCLUDE','LIB','CC','CXX','CI','USERPROFILE','LOCALAPPDATA')}
    stages.common = dict(tools=dict(tools),platform=platform.platform(),python=sys.version,
                         environment=digest(environment),runner=sha(Path(__file__)))
    stages.inputs = stages.common
    piik_web = 'web' in plan['selected'] and any(p.startswith(('integrations/piik/', 'scripts/piik-client'))
                                                for p in plan['changes']['web'])
    native_server = plan['strategy']=='full' or plan['windows']
    if not (native_server or piik_web):
        return None
    pin = read(root / 'integrations/piik/source.json')
    upstream = root / 'integrations/piik/.deps/upstream'
    upstream.parent.mkdir(exist_ok=True)
    seed = Path(os.getenv('XIAOYUYIN_PIIK_SOURCE') or original / upstream.relative_to(root))
    if not (upstream / '.git').exists():
        local = seed.is_dir() and subprocess.run(['git','-C',str(seed),'cat-file','-e',pin['revision']+'^{commit}'],
                                                  stderr=subprocess.DEVNULL).returncode == 0
        subprocess.run(['git','clone',str(seed) if local else pin['repository'],str(upstream)], check=True)
    def git(*args):
        return subprocess.check_output(['git',*args],cwd=upstream,text=True).strip()
    if git('status','--porcelain'):
        raise RuntimeError('Release Piik checkout has unexpected changes')
    if subprocess.run(['git','cat-file','-e',pin['revision']+'^{commit}'],cwd=upstream,
                      stderr=subprocess.DEVNULL).returncode:
        local = seed.is_dir() and subprocess.run(['git','-C',str(seed),'cat-file','-e',pin['revision']+'^{commit}'],
                                                 stderr=subprocess.DEVNULL).returncode == 0
        subprocess.run(['git','fetch',str(seed) if local else pin['repository'],pin['revision']],cwd=upstream,check=True)
    if git('rev-parse','HEAD') != pin['revision']:
        subprocess.run(['git','checkout','--detach',pin['revision']],cwd=upstream,check=True)
    if git('status','--porcelain'):
        raise RuntimeError('Pinned checkout dirty')
    if native_server:
        version = next(l.split()[1] for l in (upstream/'go.mod').read_text().splitlines() if l.startswith('go '))
        installed = Path.home()/f'go/pkg/mod/golang.org/toolchain@v0.0.1-go{version}.windows-amd64/bin/go.exe'
        go = required(Path(os.getenv('PIIK_GO') or shutil.which('go') or installed))
        os.environ['PIIK_GO'] = str(go)
        os.environ['PATH'] = str(go.parent)+os.pathsep+os.environ['PATH']
        tools['go'] = sha(go)
    if plan['windows']:
        notes = read(root/'desktop/windows/release-history.json')[0]
        if notes.get('version') != plan['components']['windows']['version'] or not notes.get('notes','').strip():
            raise RuntimeError('Fill the current Windows release history before building')
        kits = Path(os.environ['ProgramFiles(x86)'])/'Windows Kits/10'
        vswhere = required(Path(os.environ['ProgramFiles(x86)'])/'Microsoft Visual Studio/Installer/vswhere.exe')
        vs = subprocess.check_output([vswhere,'-latest','-products','*','-requires',
              'Microsoft.VisualStudio.Component.VC.Tools.x86.x64','-property','installationPath'], text=True).strip()
        vcbase = Path(vs)/'VC/Tools/MSVC'
        vc = max((p for p in vcbase.iterdir() if (p/'bin/Hostx64/x64/cl.exe').exists()),key=lambda p:tuple(map(int,p.name.split('.'))))
        sdk = max((p for p in (kits/'Include').iterdir() if (p/'um/windows.h').exists()),key=lambda p:tuple(map(int,p.name.split('.'))))
        inc = [vc/'include', *(sdk/n for n in ('ucrt','shared','um','winrt','cppwinrt'))]
        libs = [vc/'lib/x64', *(kits/'Lib'/sdk.name/n/'x64' for n in ('ucrt','um'))]
        required(libs[-1]/'windowsapp.lib')
        os.environ.update(VCToolsInstallDir=str(vc), INCLUDE=';'.join(map(str,inc)), LIB=';'.join(map(str,libs)),
                          PATH=str(vc/'bin/Hostx64/x64')+';'+str(kits/'bin'/sdk.name/'x64')+';'+os.environ['PATH'])
        tools.update(vcVersion=vc.name, msvc=sha(required(vc/'bin/Hostx64/x64/cl.exe')), linker=sha(required(vc/'bin/Hostx64/x64/link.exe')),sdk=sdk.name)
        pins = read(upstream/'native/capture/windows/webrtc-dependencies.json')
        pool = Path('build/encoder-pool')
        (upstream/pool).mkdir(parents=True,exist_ok=True)
        for filename, spec in [('webrtc.windows_x86_64.zip',pins['webrtc']),('msvc-crt.vsix',pins['msvc']['crt']),('msvc-tools.vsix',pins['msvc']['tools'])]:
            pin_file(spec['url'],spec['sha256'],upstream/pool/filename,seed/pool/filename)
        # Compile and link using the exact environment the native child inherits.
        probe = store/'probe.cpp'
        probe.write_text('#include <windows.h>\nint main(){return GetCurrentProcessId()==0;}\n')
        subprocess.run(['cl.exe','/nologo',str(probe),'kernel32.lib'],cwd=store,check=True)
        os.environ['XY_NATIVE_TOOLCHAIN_READY']='1'
    stages.inputs = dict(tools=tools, platform=platform.platform(), python=sys.version,
                         environment=stages.common['environment'], runner=sha(Path(__file__)))
    return upstream

@contextmanager
def scratch(parent):
    import tempfile
    path = Path(tempfile.mkdtemp(prefix='scratch-', dir=parent))
    try:
        yield path
    finally:
        try:
            shutil.rmtree(path)
        except OSError as error:
            print(f'Cleanup deferred: {path}: {error}', file=sys.stderr)


def maintain(store):
    # Under the local build lock, expire only disposable cache entries and named scratch.
    cutoff = time.time() - 30 * 86400
    candidates = list((store/'receipts').glob('*')) + list((store/'tmp').glob('scratch-*'))
    candidates += list((store/'delta').glob('*'))
    for path in candidates:
        try:
            if (path.resolve().parent != path.parent or path.stat().st_mtime >= cutoff
                    or not (re.fullmatch(r'[0-9a-f]{64}(\.(json|log))?',path.name)
                            or path.name.startswith('scratch-'))):
                continue
            if path.is_dir():
                shutil.rmtree(path)
            else:
                path.unlink()
        except OSError as error:
            print(f'Cleanup deferred: {path}: {error}',file=sys.stderr)
