import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from sanitize import ENVIRONMENT_KEYS, sanitize_json, sanitize_text

BUILD_INPUTS = (
    '.cargo', 'Cargo.toml', 'Cargo.lock', 'build.rs', 'rust-toolchain.toml',
    'assets', 'compat', 'native', 'src', 'ui',
)
TEST_RESULT = re.compile(
    r'^test result: (?P<status>ok|FAILED)\. (?P<passed>\d+) passed; (?P<failed>\d+) failed; '
    r'(?P<ignored>\d+) ignored; (?P<measured>\d+) measured; (?P<filtered_out>\d+) filtered out; '
    r'finished in (?P<seconds>[\d.]+)s$',
    re.MULTILINE,
)


def capture(checkout: Path, *command: str) -> str:
    return subprocess.check_output(command, cwd=checkout, encoding='utf-8').strip()


def clean_revision(checkout: Path) -> str:
    if Path(capture(checkout, 'git', 'rev-parse', '--show-toplevel')) != checkout:
        raise ValueError('Expected the root of a Git checkout')
    status = capture(checkout, 'git', 'status', '--porcelain', '--untracked-files=all', '--', *BUILD_INPUTS)
    if status:
        raise ValueError(f'Build inputs differ from Git HEAD:\n{status}')
    return capture(checkout, 'git', 'rev-parse', 'HEAD')


def sha256(path: Path) -> str:
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def build_artifact(log: str, checkout: Path) -> tuple[str, list[dict[str, Any]]]:
    messages = []
    lines = []
    for line in log.splitlines():
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            lines.append(line)
            continue
        if message.get('reason') == 'build-script-executed':
            messages.append(message)
        if (message.get('reason') == 'compiler-artifact' and message.get('executable')
                and message['manifest_path'] == str(checkout / 'Cargo.toml')
                and message['target']['name'] == 'trame-desktop' and 'bin' in message['target']['kind']):
            messages.append(message)
            lines.append(line)
        if message.get('reason') == 'build-finished':
            lines.append(line)
    return '\n'.join(lines) + '\n', messages


def build_result(messages: list[dict[str, Any]], binary_output: Path | None) -> dict[str, Any]:
    artifacts = [message for message in messages if message['reason'] == 'compiler-artifact']
    if len(artifacts) != 1:
        raise ValueError(f'Expected one Cargo executable artifact, got {len(artifacts)}')
    artifact = artifacts[0]
    executable = Path(artifact['executable'])
    digest = sha256(executable)
    result = {
        'executable': str(executable), 'binary_sha256': digest, 'cargo_fresh': artifact['fresh'],
        'features': artifact['features'],
    }
    for message in messages:
        if message['reason'] == 'build-script-executed' and message['package_id'] == artifact['package_id']:
            output_dir = Path(message['out_dir'])
            result['js_sha256'] = sha256(output_dir / 'gallery.js')
            result['hbc_sha256'] = sha256(output_dir / 'gallery.hbc')
    if binary_output is not None:
        if binary_output.exists():
            raise ValueError('Binary output already exists')
        binary_output.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(executable, binary_output)
        if sha256(binary_output) != digest:
            binary_output.unlink()
            raise ValueError('Cargo executable changed while copying it')
        result['binary_output'] = str(binary_output)
    return result


def test_result(log: str) -> dict[str, Any]:
    return {
        'suites': [
            {'status': match['status'], **{key: int(match[key]) for key in (
                'passed', 'failed', 'ignored', 'measured', 'filtered_out',
            )}, 'seconds': float(match['seconds'])}
            for match in TEST_RESULT.finditer(log)
        ],
        'ignored_tests': [line for line in log.splitlines() if re.match(r'^test .* \.\.\. ignored\b', line)],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description='Capture Cargo build and test provenance for Wayland evidence.')
    parser.add_argument('action', choices=('build', 'test'))
    parser.add_argument('checkout', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--target-dir', type=Path)
    parser.add_argument('--binary-output', type=Path, help='Copy the built executable to an unused path')
    parser.add_argument('--jobs', type=int, default=3)
    parser.add_argument('--offline', action='store_true')
    args = parser.parse_args()
    if args.binary_output is not None and (args.action != 'build' or args.binary_output.exists()):
        parser.error('--binary-output needs a build and an unused path')

    checkout = args.checkout.resolve()
    target_dir = args.target_dir.resolve() if args.target_dir else checkout / 'target'
    command = ['cargo', args.action, '--locked', '--color', 'never', '--jobs', str(args.jobs),
               '--target-dir', str(target_dir)]
    if args.offline:
        command.append('--offline')
    building = args.action == 'build'
    if building:
        command.extend(('--release', '--bin', 'trame-desktop', '--message-format=json-render-diagnostics'))
    metadata = args.output / ('build.json' if building else 'checks.json')
    log_path = args.output / ('build.log' if building else 'cargo-test.log')
    if metadata.exists() or log_path.exists():
        parser.error('Evidence output already exists')

    try:
        revision = clean_revision(checkout)
        result = {
            'git_revision': revision,
            'cargo_lock_sha256': sha256(checkout / 'Cargo.lock'),
            'cargo': capture(checkout, 'cargo', '--version'),
            'rustc': capture(checkout, 'rustc', '--version'),
            'command': command,
            'environment': {key: os.environ[key] for key in sorted(ENVIRONMENT_KEYS) if key in os.environ},
            'log': log_path.name,
        }
        args.output.mkdir(parents=True, exist_ok=True)
        with log_path.open('x', encoding='utf-8') as stream:
            process = subprocess.run(command, cwd=checkout, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                     encoding='utf-8', errors='replace', check=False)
            log, messages = build_artifact(process.stdout, checkout) if building else (process.stdout, [])
            stream.write(sanitize_text(log))
        if clean_revision(checkout) != revision:
            raise ValueError('Git HEAD changed during Cargo invocation')
        result['exit_code'] = process.returncode
        if building:
            if process.returncode:
                raise ValueError(f'Cargo build exited {process.returncode}; see {log_path.name}')
            result.update(build_result(messages, args.binary_output))
        else:
            result.update(test_result(log))
            if not process.returncode and not result['suites']:
                raise ValueError(f'Cargo emitted no test results; see {log_path.name}')
        with metadata.open('x', encoding='utf-8') as stream:
            json.dump(sanitize_json(result), stream, indent=2)
            stream.write('\n')
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, sanitize_text(f'{error}\n'))
    return process.returncode


if __name__ == '__main__':
    raise SystemExit(main())
