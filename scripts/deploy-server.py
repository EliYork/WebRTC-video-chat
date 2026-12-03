#!/usr/bin/env python3
"""Run on the authorized Linux server. Private backup first; never restore live chat data."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tarfile
import time
import urllib.request

ROOT = Path('/www/wwwroot/voice.eliyork.com')
BACKUPS = Path('/www/backup/voice-deploy')
os.environ['PATH'] = '/www/server/nodejs/v24.15.0/bin:' + os.environ['PATH']
TARGETS = ['src', 'package.json', 'package-lock.json', 'integrations/piik',
           'scripts/piik-production.config.cjs', 'voice-build-manifest.json']


def run(*args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs)


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def lock_dependencies(path):
    lock = json.loads(path.read_text())
    lock.pop('version', None)
    workspace = lock['packages']['']
    workspace.pop('version', None)
    workspace.pop('engines', None)
    return lock


def unused_port(kind=socket.SOCK_STREAM):
    with socket.socket(type=kind) as listener:
        listener.bind(('127.0.0.1', 0))
        return listener.getsockname()[1]


def saved_app(directory, name):
    return next((p['pm2_env'] for p in json.loads((directory / 'pm2-before.json').read_text())
                 if p['name'] == name), None)


def app_environment(app):
    # PM2 stores the effective environment both in env and on pm2_env.
    return {**{k: v for k, v in app.get('env', {}).items() if isinstance(v, str)},
            **{k: v for k, v in app.items() if k.isupper() and isinstance(v, str)}}


def restore_go(directory, app):
    assert Path(app['pm_cwd']) == ROOT
    definition = {'name': 'voice-piik', 'cwd': app['pm_cwd'],
                  'script': app['pm_exec_path'], 'interpreter': app.get('exec_interpreter', 'none'),
                  'env': app_environment(app)}
    for key in ['autorestart', 'restart_delay', 'max_memory_restart', 'min_uptime', 'max_restarts', 'kill_timeout']:
        if key in app: definition[key] = app[key]
    config = directory / 'restore-piik.config.json'
    config.write_text(json.dumps({'apps': [definition]}))
    run('pm2', 'start', str(config), '--only', 'voice-piik')
    if app.get('status') != 'online': run('pm2', 'stop', 'voice-piik')


def health(url, revision=None, *, require_media=False):
    for _ in range(60):
        try:
            with urllib.request.urlopen(url, timeout=3) as response:
                data = json.load(response)
            if (data.get('ok') is True and (not revision or data.get('build') == revision)
                    and (not (revision or require_media) or data.get('mediaReady') is True)):
                return data
        except Exception:
            pass
        time.sleep(.25)
    raise RuntimeError('health failed: ' + url)


def backup():
    assert ROOT.is_dir() and (ROOT / 'node_modules').is_dir()
    directory = BACKUPS / time.strftime('xiaoyuyin-server-%Y%m%d-%H%M%S', time.gmtime())
    directory.mkdir(mode=0o700)
    os.chmod(directory, 0o700)
    state = json.loads(run('pm2', 'jlist'))
    (directory / 'pm2-before.json').write_text(json.dumps(state))
    voice = next(p for p in state if p['name'] == 'voice-room')
    assert voice['pm2_env']['status'] == 'online'
    assert Path(voice['pm2_env']['pm_cwd']) == ROOT
    present = []
    for relative in TARGETS:
        source = ROOT / relative
        if source.exists():
            dest = directory / 'runtime' / relative
            dest.parent.mkdir(parents=True, exist_ok=True)
            if source.is_dir(): shutil.copytree(source, dest)
            else: shutil.copy2(source, dest)
            present.append(relative)
    for name in ['.env', 'data']:
        source = ROOT / name
        if source.exists():
            if source.is_dir(): shutil.copytree(source, directory / name)
            else: shutil.copy2(source, directory / name)
    for name in ['.env.example', 'LICENSE', 'docs/RELEASE.md']:
        source = ROOT / name
        if source.is_file():
            dest = directory / 'supporting-code' / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, dest)
    nginx = Path('/www/server/panel/vhost/nginx')
    with tarfile.open(directory / 'nginx-backup.tar.gz', 'w:gz') as archive:
        for source in [nginx / 'voice.eliyork.com.conf',
                       nginx / 'proxy/voice.eliyork.com', nginx / 'extension/voice.eliyork.com',
                       nginx / 'well-known/voice.eliyork.com.conf', nginx / 'rewrite/voice.eliyork.com.conf',
                       Path('/www/server/panel/vhost/cert/voice.eliyork.com'),
                       Path('/www/server/nginx/conf/nginx.conf')]:
            if source.exists(): archive.add(source, arcname=str(source).lstrip('/'))
    dump = Path('/root/.pm2/dump.pm2')
    if dump.exists(): shutil.copy2(dump, directory / 'dump.pm2')
    info = {'present': present, 'envHash': digest(ROOT / '.env'),
            'lockHash': digest(ROOT / 'package-lock.json'),
            'serverHash': digest(ROOT / 'src/server.js'), 'created': time.time()}
    hashes = {}
    for path in (directory / 'runtime').rglob('*'):
        if path.is_file():
            relative = str(path.relative_to(directory / 'runtime'))
            hashes[relative] = digest(path)
            assert hashes[relative] == digest(ROOT / relative), 'backup readback mismatch'
    info['runtimeHashes'] = hashes
    (directory / 'backup.json').write_text(json.dumps(info, indent=2))
    shutil.copy2(__file__, directory / 'deploy.py')
    shutil.copy2(Path(__file__).with_name('xiaoyuyin_release.py'), directory / 'xiaoyuyin_release.py')
    (directory / 'rollback.sh').write_text('#!/bin/sh\nset -eu\nexec python3 "' + str(directory / 'deploy.py') + '" rollback "' + str(directory) + '"\n')
    os.chmod(directory / 'rollback.sh', 0o700)
    print(directory)


def checked(directory):
    directory = directory.resolve()
    assert directory.parent == BACKUPS and directory.name.startswith(('piik-', 'xiaoyuyin-server-'))
    assert (directory / 'backup.json').is_file()
    return directory


def prepare(directory, archive_path, expected):
    directory = checked(directory)
    assert digest(archive_path) == expected, 'upload hash mismatch'
    stage = directory / 'candidate'
    assert not stage.exists()
    stage.mkdir()
    with tarfile.open(archive_path) as archive:
        members = archive.getmembers()
        names = [m.name for m in members]
        assert len(set(names)) == len(names)
        manifest = json.load(archive.extractfile('manifest.json'))
        assert set(names) == set(manifest['files']) | {'manifest.json'}
        for member in members:
            assert member.isfile() and not member.name.startswith('/')
            assert '..' not in Path(member.name).parts
            assert member.name.startswith(('src/', 'integrations/piik/.build/')) or member.name in {
                'manifest.json', 'package.json', 'package-lock.json', '.env.example', 'LICENSE',
                'docs/RELEASE.md', 'scripts/piik-production.config.cjs',
                'integrations/piik/source.json', 'integrations/piik/LICENSE-Piik.txt',
            }
            content = archive.extractfile(member).read()
            if member.name != 'manifest.json':
                assert hashlib.sha256(content).hexdigest() == manifest['files'][member.name]
            dest = stage / member.name
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(content)
    dependencies_changed = lock_dependencies(stage / 'package-lock.json') != lock_dependencies(ROOT / 'package-lock.json')
    if dependencies_changed:
        if stage.stat().st_dev != ROOT.stat().st_dev:
            raise RuntimeError('Atomic dependency swap requires the same filesystem')
        with (directory / 'candidate-npm.log').open('w') as log:
            subprocess.run(['npm', 'ci', '--omit=dev', '--no-audit', '--no-fund'],
                           cwd=stage, stdout=log, stderr=subprocess.STDOUT, check=True)
    else:
        (stage / 'node_modules').symlink_to(ROOT / 'node_modules', target_is_directory=True)
    binary = stage / 'integrations/piik/.build/piik-server'
    binary.chmod(0o700)
    config = json.loads(run('node', '-e', 'console.log(JSON.stringify(require(process.argv[1]).apps[0]))', str(stage / 'scripts/piik-production.config.cjs')))
    # Candidate Go must not bind production HTTP/STUN or test live rooms.
    go_url = f'http://127.0.0.1:{unused_port()}'
    go_env = {**os.environ, **config['env'], 'PORT': go_url.rsplit(':', 1)[1],
              'LISTEN_HOST': '127.0.0.1', 'ALLOWED_ORIGINS': go_url,
              # Production requires STUN and binds UDP 3478 on the configured address.
              'STUN_URLS': 'stun:127.0.0.2:3478', 'STUN_LISTEN_HOST': '127.0.0.2',
              'NAT_PREDICTION_ENABLED': 'false', 'ROOM_DATABASE_PATH': ':memory:',
              'SFU_UDP_PORT': '', 'SFU_ONLY': 'false',
              'SFU_LISTEN_HOST': '127.0.0.1', 'SFU_PUBLIC_IP': ''}
    previous_go = saved_app(directory, 'voice-piik')
    configured_go = {**(app_environment(previous_go) if previous_go else {}), **config['env']}
    if configured_go.get('SFU_UDP_PORT'):
        go_env.update(SFU_UDP_PORT=str(unused_port(socket.SOCK_DGRAM)),
                      SFU_PUBLIC_IP='127.0.0.1')
    children, logs = [], []
    try:
        go_log = open(directory / 'candidate-go.log', 'w')
        logs.append(go_log)
        go = subprocess.Popen([str(binary)], cwd=stage, env=go_env, stdout=go_log, stderr=subprocess.STDOUT)
        children.append(go)
        # Upstream health uses status=ok; Node checks the HTTP status.
        for _ in range(60):
            if go.poll() is not None: raise RuntimeError('candidate Go exited; see candidate-go.log')
            try:
                urllib.request.urlopen(go_url + '/healthz', timeout=2).close()
                if go.poll() is not None: raise RuntimeError('candidate Go exited')
                break
            except Exception: time.sleep(.25)
        else: raise RuntimeError('candidate Go health failed')
        node_url = f'http://127.0.0.1:{unused_port()}'
        shutil.copy2(ROOT / '.env', stage / '.env')
        node_env = {**os.environ, **app_environment(saved_app(directory, 'voice-room')),
                    'PORT': node_url.rsplit(':', 1)[1], 'HOST': '127.0.0.1', 'USE_HTTPS': 'false',
                    'PIIK_ENABLED': 'true', 'PIIK_INTERNAL_URL': go_url,
                    'VOICE_BUILD_ID': manifest['revision'], 'CHAT_HISTORY_FILE': str(directory / 'candidate-chat.json'),
                    'VOICE_DIAGNOSTICS_HISTORY_FILE': str(directory / 'candidate-voice-diagnostics.json')}
        node_log = open(directory / 'candidate-node.log', 'w')
        logs.append(node_log)
        node = subprocess.Popen(['node', str(stage / 'src/server.js')], cwd=stage, env=node_env, stdout=node_log, stderr=subprocess.STDOUT)
        children.append(node)
        result = health(node_url + '/healthz', manifest['revision'])
        # Uploaded unmodified gateway suite is adapted only to the running candidate Go.
        gateway = directory / 'gateway-test.mjs'
        text = gateway.read_text().replace("const piik = await startPiikLocal();", f"const piik = {{baseURL:'{go_url}',close(){{}}}};")
        text = text.replace("import { startPiikLocal } from './piik-local-service.mjs';", '')
        test = stage / 'scripts/candidate-gateway.mjs'
        test.write_text(text)
        with (directory / 'candidate-gateway.log').open('w') as log:
            test_env = {**os.environ, 'PIIK_GATEWAY_TEST_SFU': 'true' if go_env['SFU_UDP_PORT'] else 'false'}
            subprocess.run(['node', str(test)], cwd=stage, env=test_env,
                           stdout=log, stderr=subprocess.STDOUT, check=True)
        assert go.poll() is None and node.poll() is None, 'candidate process exited'
        usage = {}
        for name, child in [('go', go), ('node', node)]:
            usage[name] = run('ps', '-p', str(child.pid), '-o', 'rss=,%cpu=').strip()
        available = int(next(l.split()[1] for l in Path('/proc/meminfo').read_text().splitlines() if l.startswith('MemAvailable:')))
        assert available > 160 * 1024, 'insufficient available memory with candidate'
        report = {'health': result, 'rssKiB_cpuPercent': usage, 'availableKiB': available, 'passed': True,
                  'manifestHash': digest(stage / 'manifest.json')}
        (directory / 'candidate-result.json').write_text(json.dumps(report, indent=2))
        print(json.dumps(report))
    finally:
        try:
            for child in reversed(children):
                child.terminate()
                try: child.wait(timeout=8)
                except subprocess.TimeoutExpired: child.kill(); child.wait()
        finally:
            for log in logs: log.close()


def restore(directory):
    directory = checked(directory)
    info = json.loads((directory / 'backup.json').read_text())
    for relative, expected in info['runtimeHashes'].items():
        assert digest(directory / 'runtime' / relative) == expected, 'backup damaged'
    original_node = saved_app(directory, 'voice-room')
    original_go = saved_app(directory, 'voice-piik')
    assert original_node, 'missing original Node configuration'
    original_env = app_environment(original_node)
    run('pm2', 'stop', 'voice-room')
    state = json.loads(run('pm2', 'jlist'))
    if any(p['name'] == 'voice-piik' for p in state): run('pm2', 'delete', 'voice-piik')
    previous_dependencies = directory / 'previous-node_modules'
    if previous_dependencies.exists():
        if (ROOT / 'node_modules').exists():
            (ROOT / 'node_modules').rename(directory / f'failed-node_modules-{time.time_ns()}')
        previous_dependencies.rename(ROOT / 'node_modules')
    for relative in TARGETS:
        dest = ROOT / relative
        if dest.is_dir(): shutil.rmtree(dest)
        elif dest.exists(): dest.unlink()
        if relative in info['present']:
            source = directory / 'runtime' / relative
            dest.parent.mkdir(parents=True, exist_ok=True)
            if source.is_dir(): shutil.copytree(source, dest)
            else: shutil.copy2(source, dest)
    if original_go: restore_go(directory, original_go)
    env = {**os.environ, **original_env,
           'PIIK_ENABLED': original_env.get('PIIK_ENABLED', 'false'),
           'PIIK_INTERNAL_URL': original_env.get('PIIK_INTERNAL_URL', 'http://127.0.0.1:17887'),
           'HOST': original_env.get('HOST', 'localhost'),
           'VOICE_BUILD_ID': original_env.get('VOICE_BUILD_ID', '')}
    run('pm2', 'restart', 'voice-room', '--update-env', env=env)
    for _ in range(60):
        try:
            urllib.request.urlopen('http://127.0.0.1:3000/room/lobby', timeout=3).close()
            break
        except Exception: time.sleep(.25)
    else: raise RuntimeError('rollback Node health failed')
    try:
        health('http://127.0.0.1:3000/readyz', env['VOICE_BUILD_ID'], require_media=True)
    except RuntimeError as error:
        raise RuntimeError('rollback media readiness failed') from error
    assert digest(ROOT / '.env') == info['envHash']
    run('pm2', 'save')
    print('Rolled back code; live chat and .env preserved.')


def verify_release_candidate(directory):
    result = json.loads((directory / 'candidate-result.json').read_text())
    stage = directory / 'candidate'
    manifest = json.loads((stage / 'manifest.json').read_text())
    if manifest.get('kind') != 'release' or manifest.get('dirty') is not False:
        raise RuntimeError('Production activation requires a clean formal Piik release')
    if result.get('passed') is not True or result.get('manifestHash') != digest(stage / 'manifest.json'):
        raise RuntimeError('Formal release must match the prepared candidate manifest')
    for name, expected in manifest['files'].items():
        if digest(stage / name) != expected:
            raise RuntimeError('Prepared candidate changed: ' + name)
    for name in ['src', 'integrations/piik']:
        for path in (stage / name).rglob('*'):
            if path.is_symlink() or (path.is_file() and path.relative_to(stage).as_posix() not in manifest['files']):
                raise RuntimeError('Unexpected file in prepared candidate: ' + path.relative_to(stage).as_posix())
    return manifest


def activate(directory):
    directory = checked(directory)
    manifest = verify_release_candidate(directory)
    stage = directory / 'candidate'
    before = json.loads((directory / 'backup.json').read_text())
    assert digest(ROOT / '.env') == before['envHash']
    for name, expected in before['runtimeHashes'].items():
        assert digest(ROOT / name) == expected, 'Production changed since backup: ' + name
    started = time.time()
    try:
        run('pm2', 'stop', 'voice-room')
        # An already registered Go process would otherwise keep the old binary.
        state = json.loads(run('pm2', 'jlist'))
        if any(p['name'] == 'voice-piik' for p in state): run('pm2', 'delete', 'voice-piik')
        candidate_dependencies = stage / 'node_modules'
        if not candidate_dependencies.is_symlink():
            assert candidate_dependencies.is_dir()
            (ROOT / 'node_modules').rename(directory / 'previous-node_modules')
            candidate_dependencies.rename(ROOT / 'node_modules')
        for relative in TARGETS:
            if relative == 'voice-build-manifest.json': source = stage / 'manifest.json'
            else: source = stage / relative
            dest = ROOT / relative
            if dest.is_dir(): shutil.rmtree(dest)
            elif dest.exists(): dest.unlink()
            dest.parent.mkdir(parents=True, exist_ok=True)
            if source.is_dir(): shutil.copytree(source, dest)
            else: shutil.copy2(source, dest)
        (ROOT / 'integrations/piik/.build/piik-server').chmod(0o700)
        original_go = saved_app(directory, 'voice-piik')
        live_media_keys = ('SFU_UDP_PORT', 'SFU_PUBLIC_IP', 'SFU_LISTEN_HOST', 'SFU_ONLY')
        go_environment = app_environment(original_go) if original_go else {}
        run('pm2', 'start', str(ROOT / 'scripts/piik-production.config.cjs'),
            env={**os.environ, **{key: go_environment[key] for key in live_media_keys if key in go_environment}})
        env = {**os.environ, 'PIIK_ENABLED': 'true', 'PIIK_INTERNAL_URL': 'http://127.0.0.1:17887',
               'HOST': '127.0.0.1', 'VOICE_BUILD_ID': manifest['revision']}
        run('pm2', 'restart', 'voice-room', '--update-env', env=env)
        local = health('http://127.0.0.1:3000/healthz', manifest['revision'])
        public = health('https://voice.eliyork.com/healthz', manifest['revision'])
        assert digest(ROOT / '.env') == before['envHash']
        run('pm2', 'save')
        result = {'revision': manifest['revision'], 'local': local, 'public': public,
                  'stopToHealthySeconds': round(time.time()-started, 2), 'backup': str(directory), 'activatedAt': time.time()}
        (directory / 'deployment-result.json').write_text(json.dumps(result, indent=2))
        print(json.dumps(result))
    except Exception:
        if os.getenv('XIAOYUYIN_COORDINATED') != '1':
            restore(directory)
        raise


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['backup', 'prepare', 'activate', 'rollback'])
    parser.add_argument('directory', nargs='?', type=Path)
    parser.add_argument('archive', nargs='?', type=Path)
    parser.add_argument('sha256', nargs='?')
    args = parser.parse_args()
    os.umask(0o077)
    if not __debug__:
        parser.error('Deployment validation requires Python assertions enabled')
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from xiaoyuyin_release import hold_site_lock

    site_lock = hold_site_lock(ROOT)
    if args.action == 'backup': backup()
    elif args.action == 'prepare': prepare(args.directory, args.archive, args.sha256)
    elif args.action == 'activate': activate(args.directory)
    else: restore(args.directory)
