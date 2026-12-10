import argparse
import json
import re
from pathlib import Path
from typing import Any

ENVIRONMENT_KEYS = frozenset({
    'CARGO_BUILD_JOBS', 'GDK_BACKEND', 'LANG', 'LC_ALL', 'LC_NUMERIC', 'LP_NUM_THREADS',
    'NO_AT_BRIDGE', 'PERF_RENDER_NODE', 'TRAME_DEMO', 'TRAME_DESKTOP_TRACE_COMMITS',
    'TRAME_DESKTOP_TRACE_XTEST', 'TRAME_ISOLATED', 'TRAME_OFFLINE', 'VK_DRIVER_FILES',
    'WAYLAND_DEBUG', 'XDG_SESSION_TYPE',
})
HOME_PATH = re.compile(r'''/(?:home|Users)/[^/\s"'<>:;,()\[\]\\]+|(?<![\w.-])/root(?=/|[\s"'<>:;,()\[\]]|$)''')
TEXT_SUFFIXES = frozenset({'.log', '.md', '.txt'})


def sanitize_text(text: str) -> str:
    home = Path.home()
    if home != Path('/'):
        text = re.sub(re.escape(str(home)) + r'(?=$|[/\s"\':;,()\[\]])', '$HOME', text)
    return HOME_PATH.sub('$HOME', text)


def sanitize_json(value: Any) -> Any:
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            if key in {'env', 'environment'} and isinstance(item, dict):
                item = {name: entry for name, entry in item.items() if name in ENVIRONMENT_KEYS}
            clean_key = sanitize_text(key)
            if clean_key in result:
                raise ValueError(f'Paths collide after sanitizing {clean_key}')
            result[clean_key] = sanitize_json(item)
        return result
    if isinstance(value, list):
        return [sanitize_json(item) for item in value]
    if isinstance(value, str):
        return sanitize_text(value)
    return value


def sanitize_file(path: Path) -> None:
    if path.suffix not in TEXT_SUFFIXES and path.suffix != '.json':
        return
    if path.is_symlink():
        raise ValueError(f'Evidence file is a symlink: {sanitize_text(str(path))}')
    original = path.read_text(encoding='utf-8')
    if path.suffix == '.json':
        sanitized = json.dumps(sanitize_json(json.loads(original)), indent=2, ensure_ascii=False) + '\n'
    else:
        sanitized = sanitize_text(original)
    if sanitized != original:
        path.write_text(sanitized, encoding='utf-8')


def sanitize_tree(path: Path) -> None:
    for candidate in sorted(path.rglob('*')):
        if candidate.is_file():
            sanitize_file(candidate)


def main() -> None:
    parser = argparse.ArgumentParser(description='Remove home paths and unrelated environment from evidence.')
    parser.add_argument('path', type=Path)
    path = parser.parse_args().path
    if path.is_dir():
        sanitize_tree(path)
    elif path.is_file():
        sanitize_file(path)
    else:
        parser.error('Evidence path does not exist')


if __name__ == '__main__':
    main()
