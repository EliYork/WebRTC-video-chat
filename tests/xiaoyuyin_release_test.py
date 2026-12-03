"""Local release orchestration simulations. All production paths are replaced."""
import ast
import importlib.util
import json
import os
from pathlib import Path
import sys
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(SCRIPTS))

from xiaoyuyin_release import COMPONENTS, read, runtime_dependencies, sha, shared_build_dependencies, write


def load(name):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f'{name}.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


local = load('release-xiaoyuyin')
host = load('xiaoyuyin-release-host')


class Planning(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.git('init', '-q', '-b', 'master')
        self.git('config', 'user.name', 'Release fixture')
        self.git('config', 'user.email', 'fixture@example.invalid')
        self.file('scripts/release-compatibility.json', '{"protocolEpoch":1}')
        self.file('package.json', '{"version":"1.0.7"}')
        self.file('package-lock.json', '{"packages":{"":{}}}')
        self.file('desktop/windows/package.json', '{"version":"0.1.12"}')
        self.file('src/views/index.ejs', 'old page')
        self.file('src/server.js', 'old server')
        self.file('scripts/piik-go-overlay.mjs', 'old media')
        self.previous = self.commit()
        self.baseline = {
            'manifest': {'piik': {}, 'protocolEpoch': 1, 'files': {
                name: sha(self.root / name) for name in ('src/views/index.ejs', 'src/server.js')
            }, 'components': {
                name: {'revision': self.previous, 'version': '0.1.13' if name == 'windows' else '1.0.7'}
                for name in COMPONENTS
            }},
            'packageVersion': '1.0.7', 'windowsVersion': '0.1.13',
            'runtimeDependencies': runtime_dependencies(read(self.root/'package.json'), read(self.root/'package-lock.json')),
            'sharedBuildDependencies': shared_build_dependencies(read(self.root/'package-lock.json')),
            'dependencyLockHash': sha(self.root/'package-lock.json'),
            'manifestHash': 'old-manifest', 'feedHash': 'old-feed', 'nodeBuild': self.previous,
        }

    def git(self, *args):
        return local.git(self.root, *args)

    def file(self, name, contents):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents, encoding='utf-8')

    def commit(self):
        self.git('add', '.')
        self.git('commit', '-qm', 'fixture snapshot')
        return self.git('rev-parse', 'HEAD')

    def plan(self, scope='auto'):
        return local.plan_release(self.root, self.commit(), self.baseline, scope)

    def test_web_delta_preserves_node_media_and_windows_source(self):
        self.file('src/views/index.ejs', 'new page')
        plan = self.plan()
        self.assertEqual((plan['strategy'], plan['selected']), ('delta', ['web']))
        self.assertEqual(plan['components']['web']['version'], '1.0.8')
        for name in ('node', 'media', 'windows'):
            self.assertEqual(plan['components'][name], self.baseline['manifest']['components'][name])
        # Exercise actual TAR inventory and stamping. Put release scripts outside fixture Git.
        output = Path(self.enterContext(tempfile.TemporaryDirectory()))
        with patch.object(local, 'command') as stamp:
            self.assertTrue(local.delta(self.root, output, plan, self.baseline['manifest']))
        stamp.assert_not_called()
        self.assertEqual(read(output/'plan.json')['kind'],'release')
        with tarfile.open(output / 'patch.tar.gz') as archive:
            self.assertEqual(archive.getnames(), ['src/views/index.ejs'])
        self.assertEqual(read(output / 'plan.json')['files']['src/views/index.ejs']['new'],
                         sha(self.root / 'src/views/index.ejs'))

    def test_desktop_scope_uses_public_feed_as_version_floor(self):
        self.file('desktop/windows/main.cjs', 'new desktop')
        self.file('src/server.js', 'new server')
        result = self.plan('windows')
        self.assertEqual(result['selected'], ['windows'])
        self.assertEqual(result['components']['windows']['version'], '0.1.14')
        self.assertEqual(result['strategy'], 'none')

    def test_media_uses_full_server_without_windows_rebuild(self):
        self.file('scripts/piik-production.config.cjs', 'new media configuration')
        self.assertEqual(self.plan()['selected'], ['media', 'node', 'web'])

    def test_shared_protocol_source_expands_scope(self):
        self.file('integrations/piik/source.json', '{}')
        self.assertEqual(set(self.plan('web')['selected']), set(COMPONENTS))

    def test_release_command_only_change_is_noop(self):
        self.file('package.json', '{"version":"1.0.7","scripts":{"release":"python release.py"}}')
        self.assertEqual(self.plan()['selected'], [])

    def test_protocol_epoch_requires_separate_confirmation(self):
        self.file('scripts/release-compatibility.json', '{"protocolEpoch":2}')
        with self.assertRaisesRegex(RuntimeError, 'Protocol epoch changed'):
            self.plan()


    def test_scope_includes_sfu_source_entry(self):
        self.file('scripts/sfu-client-entry.js', 'new bundle entry')
        result = self.plan()
        self.assertEqual(result['selected'], ['web'])
        self.assertIn('scripts/sfu-client-entry.js', result['changes']['web'])

    def test_scope_includes_native_av1_overlay(self):
        self.file('scripts/piik-av1-capture-overlay.mjs', 'new capture overlay')
        self.assertEqual(self.plan()['selected'], ['windows'])

    def test_shared_file_promotes_both_components_in_scoped_release(self):
        self.file('src/utils/RotatingFileLog.cjs', 'shared log changes')
        self.assertEqual(self.plan('node')['selected'], ['node', 'windows'])

    def test_node_dependency_change_does_not_rebuild_windows(self):
        self.file('package-lock.json', '{"packages":{"":{},"node_modules/ws":{"version":"8.1.0"}}}')
        self.assertEqual(self.plan()['selected'], ['media', 'node', 'web'])

    def test_shared_build_dependency_promotes_windows(self):
        self.file('package-lock.json', '{"packages":{"":{},"node_modules/esbuild":{"version":"1.0.0"}}}')
        self.assertEqual(set(self.plan()['selected']), set(COMPONENTS))

    def test_root_version_only_change_requires_full_release(self):
        self.file('package.json', '{"version":"1.1.0"}')
        result = self.plan()
        self.assertEqual(result['strategy'], 'full')
        self.assertEqual(result['components']['node']['version'], '1.1.0')

    def test_rollback_never_reuses_windows_version(self):
        self.baseline['versionFloors'] = {'windows': '0.1.15'}
        self.file('desktop/windows/main.cjs', 'fixed desktop')
        self.assertEqual(self.plan()['components']['windows']['version'], '0.1.16')

    def test_release_ref_pushes_master_and_annotated_tag_to_a_local_remote(self):
        with tempfile.TemporaryDirectory() as remote:
            subprocess.run(['git', 'init', '--bare', '-q', remote], check=True)
            self.git('remote', 'add', 'fixture', remote)
            self.git('config', 'branch.master.remote', 'fixture')
            self.git('config', 'branch.master.merge', 'refs/heads/master')
            tag = 'xiaoyuyin-release-20261203T000000-12345678'
            proof = local.release_ref(self.root, self.previous, tag)
            self.assertEqual(proof['revision'], self.previous)
            self.assertEqual(proof['tag'], tag)
            with self.assertRaises(subprocess.CalledProcessError):
                local.release_ref(self.root, self.previous, tag)
            self.assertEqual(self.git('rev-parse', tag + '^{}'), self.previous)

    def test_divergent_remote_rejects_both_master_change_and_tag(self):
        with tempfile.TemporaryDirectory() as remote, tempfile.TemporaryDirectory() as peer:
            subprocess.run(['git', 'init', '--bare', '-q', '-b', 'master', remote], check=True)
            self.git('remote', 'add', 'fixture', remote)
            self.git('push', '-u', 'fixture', 'master')
            subprocess.run(['git', 'clone', '-q', remote, peer], check=True)
            local.git(peer, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                      'commit', '--allow-empty', '-qm', 'new competing master')
            local.git(peer, 'push', 'origin', 'master')
            self.file('src/server.js', 'local competing master')
            tag = 'xiaoyuyin-release-20261203T000000-87654321'
            with self.assertRaises(subprocess.CalledProcessError):
                local.release_ref(self.root, self.commit(), tag)
            self.assertEqual(self.git('ls-remote', '--tags', 'fixture'), '')


class Transaction(unittest.TestCase):
    def exercise(self, fault=None):
        with tempfile.TemporaryDirectory() as temp:
            backups = Path(temp)
            journal = backups / 'journal'
            journal.mkdir()
            (journal/'after').mkdir()
            revision = 'a' * 40
            write(journal / 'plan.json', {'revision': revision})
            write(journal / 'desktop-plan.json', {'revision': revision, 'version': '0.1.14'})
            (journal / 'patch.tar.gz').touch()
            baseline = {'manifestHash': 'm', 'feedHash': 'f', 'nodeBuild': 'b'}
            plan = {'baseline': baseline, 'revision': revision, 'strategy': 'delta',
                    'windows': True, 'components': {'windows': {'version': '0.1.14'}}}
            events = []

            def run(journal, script, action, backup):
                kind = 'windows' if 'windows' in backup.name else 'web'
                events.append((action, kind))
                if (action, kind) == fault:
                    raise RuntimeError('injected component error')

            def publish():
                events.append(('publish', 'manifest'))
                if fault == ('publish', 'manifest'):
                    raise RuntimeError('injected manifest error')

            with patch.object(host, 'BACKUPS', backups):
                if fault:
                    with self.assertRaisesRegex(RuntimeError, 'injected'):
                        host.execute(journal, plan, run=run, observe=lambda: baseline, publish=publish)
                else:
                    host.execute(journal, plan, run=run, observe=lambda: baseline, publish=publish)
            return events, read(journal/'result.json')['status']

    def test_preflight_failure_never_activates(self):
        events, status = self.exercise(('prepare', 'windows'))
        self.assertEqual(events, [('prepare', 'web'), ('prepare', 'windows')])
        self.assertEqual(status, 'rolled-back')

    def test_windows_activation_failure_rolls_back_in_reverse_order(self):
        events, status = self.exercise(('activate', 'windows'))
        self.assertEqual(events[-2:], [('rollback', 'windows'), ('rollback', 'web')])
        self.assertEqual(status, 'rolled-back')

    def test_manifest_readback_failure_rolls_back_both_components(self):
        events, status = self.exercise(('publish', 'manifest'))
        self.assertEqual(events[-2:], [('rollback', 'windows'), ('rollback', 'web')])
        self.assertEqual(status, 'rolled-back')

    def test_success_prepares_both_before_any_activation(self):
        events, status = self.exercise()
        self.assertEqual(events, [('prepare', 'web'), ('prepare', 'windows'), ('activate', 'web'),
                                  ('activate', 'windows'), ('publish', 'manifest')])
        self.assertEqual(status, 'deployed')


class Recovery(unittest.TestCase):
    def test_rollback_resumes_at_component_that_failed_without_replaying_completed_steps(self):
        with tempfile.TemporaryDirectory() as temp:
            journal = Path(temp)
            transaction = {'status': 'activating', 'activated': ['/site/web'], 'current': '/site/windows'}
            seen = []

            def run(_, script, action, backup):
                seen.append(backup.name)
                if seen == ['windows', 'web']:
                    raise RuntimeError('process failed')

            with self.assertRaisesRegex(RuntimeError, 'Rollback failed'):
                host.rollback(journal, transaction, run)
            self.assertEqual(read(journal / 'result.json')['activated'], ['/site/web'])
            host.rollback(journal, read(journal / 'result.json'), run)
            self.assertEqual(seen, ['windows', 'web', 'web'])
            self.assertEqual(read(journal / 'result.json')['status'], 'rolled-back')

    def test_host_child_inherits_site_lock(self):
        with tempfile.TemporaryDirectory() as temp:
            with patch.object(host, 'LOCK_FD', 17), patch.object(host.subprocess, 'run') as run:
                run.return_value.returncode = 0
                host.invoke(Path(temp), Path('deploy.py'), 'activate', Path(temp))
                kwargs = run.call_args.kwargs
                self.assertEqual(kwargs['pass_fds'], (17,))
                self.assertEqual(kwargs['env']['XIAOYUYIN_LOCK_FD'], '17')

    @unittest.skipIf(os.name == 'nt', 'flock requires Linux')
    def test_site_lock_survives_parent_handle_close_until_child_exits(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with host.hold_site_lock(root) as lock:
                child = subprocess.Popen([sys.executable, '-c', 'import sys; sys.stdin.read()'],
                                         stdin=subprocess.PIPE, pass_fds=(lock.fileno(),))
            try:
                with self.assertRaisesRegex(RuntimeError, 'holds the site lock'):
                    host.hold_site_lock(root)
            finally:
                child.communicate(timeout=5)
            with host.hold_site_lock(root):
                pass

    def test_desktop_rollback_restores_feed_but_retains_issued_download(self):
        script = SCRIPTS / 'deploy-desktop-update.py'
        tree = ast.parse(script.read_text(encoding='utf-8'))
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            backup, live = root / 'backup', root / 'live'
            feed, installer = 'downloads/windows/latest.yml', 'downloads/windows/installer.exe'
            (live / feed).parent.mkdir(parents=True)
            (backup / 'before' / feed).parent.mkdir(parents=True)
            (backup / 'before' / feed).write_text('previous feed')
            (backup / 'before/activation-manifest.json').write_text('{}')
            (backup / 'activation-manifest.sha256').write_text(sha(backup / 'before/activation-manifest.json'))
            write(backup / 'snapshot.json', {installer: False, feed: True})
            (live / installer).write_text('published installer')
            (live / feed).write_text('new feed')
            namespace = {'backup': backup, 'ROOT': live, 'NGINX': root / 'nginx', 'BIN': 'nginx',
                         'plan': {'beforeFeedHash': 'previous'}, 'downloads': {feed, installer},
                         'json': json, 'sha': sha, 'run': lambda *args: None,
                         'replace': lambda source, dest: dest.write_bytes(source.read_bytes())}
            func = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'rollback')
            exec(compile(ast.Module(body=[func], type_ignores=[]), str(script), 'exec'), namespace)
            namespace['rollback']()
            self.assertEqual((live / feed).read_text(), 'previous feed')
            self.assertEqual((live / installer).read_text(), 'published installer')
