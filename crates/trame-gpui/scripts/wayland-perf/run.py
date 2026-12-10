import argparse
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

from sanitize import sanitize_tree

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parents[1]


def main() -> None:
    parser = argparse.ArgumentParser(description='Run the corrected M9 comparison in private Wayland sessions.')
    parser.add_argument('nitro', type=Path, help='Prepared M9 Nitro worktree with both extracted packages')
    parser.add_argument('output', type=Path)
    parser.add_argument('--product', choices=('gpui', 'nitro'), required=True)
    parser.add_argument('--binary', type=Path, help='Overlay a GPUI release binary onto its packaged resources')
    parser.add_argument('--render-node', type=Path, help='Intel DRM render node (default: lavapipe and Pixman)')
    parser.add_argument('--wlroots', type=Path, default=PROJECT / '.scratch/wlr/libwlroots-0.18.so',
                        help='Pinned M9 wlroots rebuilt with GLES2 and GBM')
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--wake', action='store_true', help='Check app wakeups and periodic painting')
    modes.add_argument('--wake-baseline', type=Path, help='Pair three hardware wake trials with the candidate')
    modes.add_argument('--allocations', action='store_true', help='Sample a build carrying allocations.patch')
    modes.add_argument('--startup-baseline', type=Path, help='Pair six startup-only trials with the candidate')
    modes.add_argument('--full-baseline', type=Path, help='Interleave six complete trials per executable')
    parser.add_argument('--wake-source', type=Path, help='Release gallery.js shared by both paired wake executables')
    parser.add_argument('--trace-startup', action='store_true', help='Record protocol and Vulkan phases for startup-only pairs')
    args = parser.parse_args()
    if args.trace_startup and not args.startup_baseline:
        parser.error('--trace-startup requires --startup-baseline')
    root = args.nitro.resolve(strict=True)
    gpui_mode = args.wake or args.wake_baseline or args.allocations or args.startup_baseline or args.full_baseline
    if args.product == 'nitro' and (args.binary or gpui_mode):
        parser.error('GPUI binaries and diagnostics require --product gpui')
    baseline = args.full_baseline or args.startup_baseline
    if baseline and not args.binary:
        parser.error('Paired startups require a candidate --binary')
    if args.wake_baseline and not all((args.binary, args.render_node, args.wake_source)):
        parser.error('Paired wake trials require --binary, --render-node and --wake-source')
    if args.wake_source and not args.wake_baseline:
        parser.error('--wake-source requires --wake-baseline')
    env = os.environ.copy()
    for name in ('PERF_RENDER_NODE', 'PERF_GPUI_BINARY'):
        env.pop(name, None)
    if args.render_node:
        node = args.render_node.resolve(strict=True)
        if node.parent != Path('/dev/dri') or not node.name.startswith('renderD') or not stat.S_ISCHR(node.stat().st_mode):
            parser.error('Expected a DRM render node')
        vendor = Path('/sys/class/drm') / node.name / 'device/vendor'
        if vendor.read_text().strip() != '0x8086':
            parser.error('This comparison uses the Intel Mesa ICD')
        env['PERF_RENDER_NODE'] = str(node)
        env['PERF_WLROOTS'] = str(args.wlroots.resolve(strict=True))
    if args.binary:
        env['PERF_GPUI_BINARY'] = str(args.binary.resolve(strict=True))
        with args.binary.open('rb') as binary:
            expected_sha = hashlib.file_digest(binary, 'sha256').hexdigest()
    else:
        expected_sha = None
    args.output.mkdir(parents=True, exist_ok=False)
    with tempfile.TemporaryDirectory(dir=root / '.scratch', prefix='perf-') as name:
        work = Path(name)
        scripts = work / 'scripts'
        shutil.copytree(root / 'scripts', scripts, ignore=shutil.ignore_patterns('__pycache__'))
        subprocess.run(['patch', '--batch', '--forward', '-p1', '-i', HERE / 'm9.patch'], cwd=work, check=True)
        subprocess.run(['patch', '--batch', '-p1', '-i', HERE / 'timing.patch'], cwd=work, check=True)
        if args.trace_startup:
            (scripts / 'trace-startup').touch()
        if args.product == 'gpui':
            lib_dir = scripts / 'wsi-probe'
            lib_dir.mkdir()
            loader = subprocess.check_output(['cc', '-print-file-name=libvulkan.so.1'], text=True).strip()
            loader = Path(loader).resolve(strict=True)
            subprocess.run(['cc', '-Wall', '-Wextra', '-Werror', '-O2', '-fPIC', '-shared',
                            f'-DSYSTEM_VULKAN="{loader}"', HERE / 'wsi-probe.c',
                            '-ldl', '-o', lib_dir / 'libvulkan.so.1'], check=True)
        shutil.copyfile(HERE / 'probes.py', scripts / 'perf_probes.py')
        if args.allocations:
            shutil.copyfile(HERE / 'allocations.py', scripts / 'perf_allocations.py')
        if args.wake:
            for filename in ('animation.py', 'animation.js'):
                shutil.copyfile(HERE / filename, scripts / filename)
            shutil.copyfile(PROJECT / 'native/host.js', scripts / 'perf-host.js')
            shutil.copyfile(PROJECT / 'scripts/check-wayland-wake.py', scripts / 'check-wayland-wake.py')
        if args.wake_baseline:
            for filename in ('wake_events.py', 'wake-probe.js'):
                shutil.copyfile(HERE / filename, scripts / filename)
            shutil.copyfile(args.wake_source.resolve(strict=True), scripts / 'wake-app.js')
        # Resolve the original harness root before entering the private mount namespace.
        wrapper = work / 'namespace.py'
        shutil.copyfile(scripts / 'compare_namespace.py', wrapper)
        env.update(PYTHONPATH=str(root / 'scripts'), PERF_HARNESS_OVERLAY=str(work))
        module = 'compare_gpui' if args.product == 'gpui' else 'compare_measure'

        def run(script: str, dest: Path, flags: list[str | Path]) -> None:
            command = [sys.executable, '-B', wrapper, args.product, '--', '/usr/bin/python3', '-B',
                       root / f'scripts/{script}.py', 'wayland', 'C', '--output', dest, *flags]
            try:
                subprocess.run(command, cwd=root, env=env, check=True)
            except subprocess.CalledProcessError:
                if dest.is_dir():
                    failed = args.output / 'failed' / dest.name if args.wake_baseline else args.output / 'failed'
                    shutil.copytree(dest, failed)
                    sanitize_tree(failed)
                raise

        if args.wake_baseline:
            binaries = {'before': args.wake_baseline.resolve(strict=True), 'after': args.binary.resolve(strict=True)}
            with binaries['before'].open('rb') as binary:
                before_sha = hashlib.file_digest(binary, 'sha256').hexdigest()
            digests = {'before': before_sha, 'after': expected_sha}
            common = {'board', 'resize', 'scale', 'focus', 'hidden', 'drag', 'ime'}
            for pair in range(1, 4):
                for case in (('before', 'after') if pair % 2 else ('after', 'before')):
                    env['PERF_GPUI_BINARY'] = str(binaries[case])
                    trial = work / f'wake-{pair}-{case}'
                    run('wake_events', trial, ['--fault'] if case == 'after' else [])
                    metrics = json.loads((trial / 'metrics.json').read_text())
                    if not metrics.get('clean_shutdown') or metrics['binary_sha256'] != digests[case]:
                        raise RuntimeError(f'Invalid wake trial {trial.name}')
                    if not common <= metrics.keys() or ('skipped_acquire' in metrics) != (case == 'after'):
                        raise RuntimeError(f'Incomplete wake trial {trial.name}')
                    sanitize_tree(trial)
                    shutil.copytree(trial, args.output / trial.name)
            return

        calibration = work / 'calibration'
        run(module, calibration, ['--calibrate'])
        flags = ['--calibration', calibration / 'calibration.json']
        if baseline:
            binaries = {'before': baseline.resolve(strict=True), 'after': args.binary.resolve(strict=True)}
            digests = {}
            for case, path in binaries.items():
                with path.open('rb') as binary:
                    digests[case] = hashlib.file_digest(binary, 'sha256').hexdigest()
            for pair in range(1, 7):
                for case in (('before', 'after') if pair % 2 else ('after', 'before')):
                    env['PERF_GPUI_BINARY'] = str(binaries[case])
                    trial = work / f'pair-{pair}-{case}'
                    run(module, trial, [*flags, '--full'] if args.full_baseline else flags)
                    metrics = json.loads((trial / 'metrics.json').read_text())
                    if args.full_baseline and any(key not in metrics for key in ('typing', 'terminal_echo', 'idle', 'drawer')):
                        raise RuntimeError('Incomplete paired full trial')
                    if not metrics.get('clean_shutdown') or metrics['binary_sha256'] != digests[case]:
                        raise RuntimeError(f'Invalid startup pair {pair} {case}')
                    sanitize_tree(trial)
                    shutil.copyfile(trial / 'metrics.json', args.output / f'{trial.name}.json')
            return
        if args.wake:
            for script, folder in [('check-wayland-wake', 'app'), ('animation', 'animation')]:
                trial = work / folder
                run(script, trial, flags)
                metrics = json.loads((trial / 'metrics.json').read_text())
                if not metrics.get('clean_shutdown') or (expected_sha and metrics['binary_sha256'] != expected_sha):
                    raise RuntimeError(f'Invalid {folder} verification run')
                sanitize_tree(trial)
                shutil.copytree(trial, args.output / folder)
            return
        for index in range(1, 4):
            trial = work / f'trial-{index}'
            if args.allocations:
                run('perf_allocations', trial, flags)
            else:
                run(module, trial, [*flags, '--full'])
            metrics = json.loads((trial / 'metrics.json').read_text())
            if expected_sha and metrics['binary_sha256'] != expected_sha:
                raise RuntimeError('Unexpected benchmark executable digest')
            if not metrics.get('clean_shutdown'):
                raise RuntimeError('Unclean benchmark shutdown')
            if not args.allocations and any(key not in metrics for key in ('typing', 'terminal_echo', 'idle', 'drawer')):
                raise RuntimeError('Incomplete benchmark metrics')
            sanitize_tree(trial)
            shutil.copyfile(trial / 'metrics.json', args.output / f'trial-{index}.json')


if __name__ == '__main__':
    main()
