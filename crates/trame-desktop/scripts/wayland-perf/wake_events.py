import argparse
import json
import os
import re
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any

from PIL import Image, ImageChops

import compare_gpui
from compare_gpui import TRACE_BOUNDS, open_page, trace_bounds
from compare_measure import (
    BUNDLE_DIGEST, CLIENT_SIZE, TARGET_TITLE, Pixels, isolation, open_api, save, seeded, wait_for,
)
from compare_namespace import namespace_attestation
from harness import AppRun, Rect, Session
from harness.ime import WaylandIME
from harness.wayland import WaylandControls
from perf_probes import verify_gpu
from provenance import binary_digest


FIXTURES = Path(__file__).resolve().parent
PROBE = re.compile(r'^wake_probe=(\{[^\n]*\})$', re.M)
COMMIT = r'^trame_commit=\d+$'
INPUT = r'wl_(?:keyboard|pointer)[#@]\d+\.(?:enter|leave|key|button|motion|axis)\('
CONFIGURE = r'(?:xdg_toplevel[#@]\d+\.configure|wp_fractional_scale_v1[#@]\d+\.preferred_scale)\('
SWAPCHAIN = r'^M9_SWAPCHAIN \d+ (\d+)$'
OUT_OF_DATE = r'^M9_ACQUIRE_OUT_OF_DATE (\d+)$'
IME_TEXT = 'é世界'
POLL_PAINT_LIMIT_MS = 500
VISIBLE_IDLE_SECONDS = 2
HIDDEN_SECONDS = 0.25
original_launch = compare_gpui.launched
original_run = compare_gpui.run


def now_ms() -> float:
    return time.monotonic_ns() / 1_000_000


def elapsed(started: float) -> float:
    return round(now_ms() - started, 2)


def after(app: AppRun, offset: int) -> str:
    with app.log.open('rb') as stream:
        stream.seek(offset)
        return stream.read().decode(errors='replace')


def mark(app: AppRun) -> int:
    return app.log.stat().st_size


def trace_event(app: AppRun, description: str, pattern: str, offset: int) -> re.Match[str]:
    return wait_for(app, description, lambda: re.search(pattern, after(app, offset), re.M), timeout=5)


class SurfaceTrace:
    def __init__(self, app: AppRun) -> None:
        self.app = app
        surface = app.wait_for(
            r'xdg_wm_base[#@]\d+\.get_xdg_surface\(new id xdg_surface[#@](\d+), wl_surface[#@](\d+)\)',
        )
        self.surface = rf'wl_surface[#@]{surface[2]}\b'
        self.attach = rf'{self.surface}\.attach\(wl_buffer[#@]\d+,'
        self.keyboard = rf'wl_keyboard[#@]\d+\.{{event}}\(\d+, {self.surface}'
        self.frame = rf'{self.surface}\.frame\(new id wl_callback[#@](\d+)\)'
        self.commit = rf'{self.surface}\.commit\(\)'
        self.toplevel = app.wait_for(rf'xdg_surface[#@]{surface[1]}\.get_toplevel\(new id xdg_toplevel[#@](\d+)\)')[1]

    def paint(self, source: str, offset: int, *, commit: bool = False) -> str:
        middle = rf'[\s\S]*?{COMMIT}' if commit else ''
        pattern = rf'({source}){middle}[\s\S]*?({self.attach})'
        return trace_event(self.app, 'buffer attach after wake source', pattern, offset)[0]

    def pending(self) -> str | None:
        pending: dict[str, bool] = {}
        pattern = rf'{self.frame}|{self.commit}|wl_callback[#@](\d+)\.done\('
        for event in re.finditer(pattern, after(self.app, 0)):
            if event[1]:
                pending[event[1]] = False
            elif event[2]:
                pending.pop(event[2], None)
            else:
                pending = dict.fromkeys(pending, True)
        return next((callback for callback, committed in pending.items() if committed), None)

    def write(self, output: Path, label: str, offset: int) -> None:
        fields = (self.attach, self.frame, self.commit, r'wl_callback[#@]\d+\.done\(',
                  PROBE.pattern, SWAPCHAIN, OUT_OF_DATE,
                  INPUT, CONFIGURE, r'zwp_text_input_v3[#@]\d+\.(?:commit_string|done)\(',
                  r'trame_event=\d+ (?:onDragStart|onDrop|onDragEnd) ', COMMIT)
        pattern = re.compile('|'.join(fields))
        lines = [line for line in after(self.app, offset).splitlines() if pattern.search(line)]
        (output / f'{label}.log').write_text('\n'.join(lines) + '\n')


def records(app: AppRun, offset: int) -> list[dict[str, Any]]:
    return [json.loads(match[1]) for match in PROBE.finditer(after(app, offset))]


def poll_for_title(app: AppRun, api: Callable, card: dict, title: str, *, idle_seconds: int = 0) -> tuple[float, dict, int]:
    def quiet_poll() -> bool | None:
        events = records(app, pause)
        timed = {row['id'] for row in events if row.get('source') == 'workspace timer'}
        return True if any(row['id'] in timed and row.get('status') == 304 for row in events) else None

    pause = mark(app)
    wait_for(app, 'idle workspace timer with an unchanged ETag', quiet_poll, timeout=12)
    offset = mark(app)
    if idle_seconds:
        time.sleep(idle_seconds)
        if re.search(rf'{INPUT}|{CONFIGURE}', after(app, offset)):
            raise RuntimeError('Input or configure intersected the board idle period')
    started = now_ms()
    api('/api/sessions', {'card': card['id'], 'branch': card['branch'], 'title': title, 'no_event': True})
    row = next(item for item in api('/api/board')['sessions'] if item['id'] == card['id'])
    if row['title'] != title:
        raise RuntimeError('The fixture title update did not persist')
    persisted = now_ms()

    def title_from_poll() -> tuple[dict, dict, dict] | None:
        events = records(app, offset)
        body = next((row for row in events if row.get('title') == title), None)
        if body is None:
            return None
        request = next(row for row in events if row['id'] == body['id'] and row['event'] == 'request')
        response = next(row for row in events if row['id'] == body['id'] and row['event'] == 'response')
        return request, response, body

    request, response, body = wait_for(app, 'workspace poll delivering changed board title', title_from_poll, timeout=8)
    if request['source'] != 'workspace timer' or response['status'] != 200:
        raise RuntimeError('The title was not delivered by an ETag poll from the workspace timer')
    if not started <= persisted <= request['ms'] <= response['ms'] <= body['ms'] <= now_ms():
        raise RuntimeError('The poll trace did not use the expected monotonic clock and event order')
    return started, {
        'wake_source': 'workspace timer → conditional GET /api/board (HTTP 200)',
        'fixture_write_ms': round(persisted - started, 2),
        'poll_request_ms': round(request['ms'] - started, 2),
        'poll_response_ms': round(response['ms'] - started, 2),
        'board_delivered_ms': round(body['ms'] - started, 2),
        'source_id': body['id'],
        'idle_before_write_seconds': idle_seconds,
    }, offset


def title_rect(app: AppRun, card_key: str) -> Rect:
    card = trace_bounds(app, card_key)
    return Rect(card.x + 6, card.y + 6, min(146, card.width - 12), 20)


def crop(pixels: Pixels, rect: Rect) -> Image.Image:
    return pixels.read((rect.x, rect.y, rect.width, rect.height))


def changed_pixels(before: Image.Image, after: Image.Image) -> int:
    return sum(ImageChops.difference(before, after).convert('L').histogram()[25:])


def title_pixels(app: AppRun, pixels: Pixels, rect: Rect, before: Image.Image | None = None) -> Image.Image:
    def sample() -> Image.Image | None:
        frame = crop(pixels, rect)
        if frame.getcolors(maxcolors=32) is None and (before is None or changed_pixels(before, frame) >= 100):
            return frame
        return None

    return wait_for(app, 'painted fixture title', sample, timeout=3)


def check_board(trace: SurfaceTrace, pixels: Pixels, api: Callable, card: dict, output: Path) -> dict:
    app = trace.app
    title = 'Wake probe visible'
    rect = title_rect(app, f'session-card-{card["id"]}')
    before = title_pixels(app, pixels, rect)
    started, timing, offset = poll_for_title(app, api, card, title, idle_seconds=VISIBLE_IDLE_SECONDS)
    source = rf'^wake_probe=\{{"event":"board","id":{timing["source_id"]},[^\n]+\}}$'
    paint = trace.paint(source, offset, commit=True)
    attached = elapsed(started)
    if re.search(rf'{INPUT}|{CONFIGURE}', after(app, offset).split(paint, 1)[0] + paint):
        raise RuntimeError('Input or configure intersected the isolated board poll')
    visible = title_pixels(app, pixels, rect, before)
    observed = elapsed(started)
    response_to_pixels = round(observed - timing['poll_response_ms'], 2)
    if response_to_pixels > POLL_PAINT_LIMIT_MS:
        raise RuntimeError(f'The board pixels took {response_to_pixels} ms after the poll response')
    before.save(output / 'board-before.png')
    visible.save(output / 'board-after.png')
    trace.write(output, 'board', offset)
    return timing | {'attach_observed_ms': attached, 'pixels_observed_ms': observed,
                     'poll_response_to_pixels_ms': response_to_pixels,
                     'changed_pixels': changed_pixels(before, visible)}


def check_resize(trace: SurfaceTrace, session: Session, controls: WaylandControls, card_key: str, output: Path) -> dict:
    app = trace.app
    size = 1160, 740
    offset, started = mark(app), now_ms()
    controls.resize(*size)
    source = rf'xdg_toplevel[#@]{trace.toplevel}\.configure\({size[0]}, {size[1]},'
    trace.paint(source, offset)
    bounds = wait_for(app, 'resized root bounds', lambda: matching_size(controls, size))
    pixels = Pixels(session, controls, bounds)
    title_pixels(app, pixels, title_rect(app, card_key)).save(output / 'resize.png')
    trace.write(output, 'resize', offset)
    return {'wake_source': 'xdg_toplevel.configure', 'client_size': size, 'observed_ms': elapsed(started)}


def matching_size(controls: WaylandControls, size: tuple[int, int]) -> Rect | None:
    bounds = controls.bounds()
    return bounds if (bounds.width, bounds.height) == size else None


def check_scale(trace: SurfaceTrace, session: Session, controls: WaylandControls, card_key: str, output: Path) -> dict:
    app = trace.app
    offset, started = mark(app), now_ms()
    session.set_scale(1.25)
    source = r'wp_fractional_scale_v1[#@]\d+\.preferred_scale\(150\)'
    trace.paint(source, offset)
    pixels = Pixels(session, controls, controls.bounds())
    rect = title_rect(app, card_key)
    frame = wait_for(app, 'scaled client crop', lambda: scaled_crop(pixels, rect), timeout=4)
    observed = elapsed(started)
    frame.save(output / 'scale.png')
    trace.write(output, 'scale', offset)
    offset = mark(app)
    session.set_scale(1)
    trace.paint(r'wp_fractional_scale_v1[#@]\d+\.preferred_scale\(120\)', offset)
    return {'wake_source': 'wp_fractional_scale_v1.preferred_scale', 'scale': 1.25,
            'sample_size_px': frame.size, 'observed_ms': observed}


def scaled_crop(pixels: Pixels, rect: Rect) -> Image.Image | None:
    frame = crop(pixels, rect)
    expected = round(rect.width * 1.25), round(rect.height * 1.25)
    matching = all(abs(actual - target) <= 1 for actual, target in zip(frame.size, expected))
    if matching and frame.getcolors(maxcolors=32) is None:
        return frame
    return None


def check_focus(trace: SurfaceTrace, controls: WaylandControls, output: Path) -> dict:
    app, wayland = trace.app, controls.wayland
    before = {item['name'] for item in wayland.ipc('-t', 'get_outputs')}
    wayland.command('mouse_warping none')
    wayland.command('create_output')

    def second_output() -> str | None:
        return next((item['name'] for item in wayland.ipc('-t', 'get_outputs') if item['name'] not in before), None)

    auxiliary = wait_for(app, 'second private headless output', second_output)
    controls.focus()
    result = {}
    changes = [('leave', lambda: wayland.command(f'focus output {auxiliary}')), ('enter', controls.focus)]
    for event, change_focus in changes:
        offset, started = mark(app), now_ms()
        change_focus()
        trace.paint(trace.keyboard.format(event=event), offset)
        result[event] = {'wake_source': f'wl_keyboard.{event}', 'observed_ms': elapsed(started)}
        trace.write(output, f'focus-{event}', offset)
    wayland.command(f'output {auxiliary} disable')
    controls.focus()
    return result


def check_hidden(trace: SurfaceTrace, session: Session, controls: WaylandControls,
                 api: Callable, card: dict, output: Path) -> dict:
    app, wayland = trace.app, controls.wayland
    original = next(row['name'] for row in wayland.ipc('-t', 'get_workspaces') if row['focused'])
    pixels = Pixels(session, controls, controls.bounds())
    card_key = f'session-card-{card["id"]}'
    before = title_pixels(app, pixels, title_rect(app, card_key))
    offset = mark(app)
    wayland.command('workspace wake-hidden')
    trace_event(app, 'keyboard leaving the hidden surface', trace.keyboard.format(event='leave'), offset)
    if any(row['visible'] for row in wayland.ipc('-t', 'get_workspaces') if row['name'] == original):
        raise RuntimeError('The test window workspace stayed visible')
    _, timing, _ = poll_for_title(app, api, card, 'Restored workspace')
    callback = wait_for(app, 'outstanding committed callback on hidden window', trace.pending, timeout=3)
    time.sleep(HIDDEN_SECONDS)
    if trace.pending() != callback:
        raise RuntimeError('No callback stayed pending while the window was hidden')
    show_offset, started = mark(app), now_ms()
    wayland.command(f'workspace "{original}"')
    trace.paint(rf'wl_callback[#@]{callback}\.done\(', show_offset)
    pixels = Pixels(session, controls, controls.bounds())
    visible = title_pixels(app, pixels, title_rect(app, card_key), before)
    observed = elapsed(started)
    before.save(output / 'hidden-before.png')
    visible.save(output / 'hidden-shown.png')
    trace.write(output, 'hidden', offset)
    return {'wake_source': 'workspace restoration → outstanding wl_callback.done', 'callback_id': int(callback),
            'minimum_pending_while_hidden_ms': round(HIDDEN_SECONDS * 1000), 'restore_observed_ms': observed,
            'hidden_update': timing, 'changed_pixels': changed_pixels(before, visible)}


def check_drag(trace: SurfaceTrace, session: Session, controls: WaylandControls, api: Callable,
               card: dict, output: Path) -> dict:
    app = trace.app
    title = title_rect(app, f'session-card-{card["id"]}')
    frame = json.loads(TRACE_BOUNDS.findall(after(app, 0))[-1])
    current = f'status-column-{card["status"]}'
    target, values = next((key, rect) for key, rect in frame.items()
                          if key.startswith('status-column-') and key != current and rect[2] > 80)
    status = target.removeprefix('status-column-')
    if status not in {row['key'] for row in api('/api/board')['statuses']}:
        raise RuntimeError('Expected an ungrouped board fixture')
    column = Rect(*(round(value) for value in values))
    destination = Rect(column.x + column.width // 2, column.y + 55, 1, 1)
    pixels = Pixels(session, controls, controls.bounds())
    if not 0 <= destination.x < pixels.bounds.width or not 0 <= destination.y < pixels.bounds.height:
        raise RuntimeError('Destination column is outside the visible board')
    offset, started = mark(app), now_ms()
    controls.drag(title, destination)
    trace.paint(r'trame_event=\d+ onDrop ', offset, commit=True)
    trace_event(app, 'native drag start and release', r'onDragStart [^\n]+[\s\S]*?onDragEnd ', offset)

    def moved_card() -> Rect | None:
        row = next(item for item in api('/api/board')['sessions'] if item['id'] == card['id'])
        rect = title_rect(app, f'session-card-{card["id"]}')
        return rect if row['status'] == status and column.x <= rect.center[0] < column.x + column.width else None

    moved = wait_for(app, 'saved card in destination column', moved_card, timeout=5)
    title_pixels(app, pixels, moved).save(output / 'drag.png')
    trace.write(output, 'drag', offset)
    return {'wake_source': 'Wayland pointer motion and release → onDrop', 'from': card['status'],
            'to': status, 'observed_ms': elapsed(started)}


def check_ime(trace: SurfaceTrace, session: Session, controls: WaylandControls, api: Callable,
              binary: Path, env: dict, output: Path) -> dict:
    app = trace.app
    text = 'Wake probe'
    page_id = api('/api/pages', {
        'title': 'IME wake probe', 'content': [{'type': 'text', 'id': 'wake-ime', 'text': text}],
    })['id']
    open_page(binary, env, page_id)
    with session.input_method(session.work / 'wake-ime.log') as ime:
        if not isinstance(ime, WaylandIME):
            raise RuntimeError('The IME check requires Wayland input-method-v2')
        controls.click(trace_bounds(app, 'block-wake-ime'))
        controls.send_key('End')
        ime.wait_active()
        editor = trace_bounds(app, 'editor-wake-ime')
        rect = Rect(editor.x, editor.y, min(200, editor.width), min(30, editor.height))
        pixels = Pixels(session, controls, controls.bounds())
        before = title_pixels(app, pixels, rect)
        offset, started = mark(app), now_ms()
        ime.commit(IME_TEXT)
        trace.paint(rf'zwp_text_input_v3[#@]\d+\.commit_string\("{IME_TEXT}"\)', offset)
        visible = title_pixels(app, pixels, rect, before)
        observed = elapsed(started)

        def persisted() -> bool | None:
            return True if api(f'/api/pages/{page_id}')['content'][0]['text'] == text + IME_TEXT else None

        wait_for(app, 'persisted IME text', persisted, timeout=5)
    before.save(output / 'ime-before.png')
    visible.save(output / 'ime-after.png')
    trace.write(output, 'ime', offset)
    return {'wake_source': 'zwp_text_input_v3.commit_string', 'committed_text': IME_TEXT,
            'changed_pixels': changed_pixels(before, visible), 'observed_ms': observed}


def check_skipped_acquire(trace: SurfaceTrace, session: Session, controls: WaylandControls,
                          env: dict, output: Path) -> dict:
    app = trace.app
    original = controls.bounds()
    size = 1320, 820
    screen = controls.wayland.output()
    x = screen.width - 1 if original.x + original.width // 2 < screen.width // 2 else 1
    y = screen.height - 1 if original.y + original.height // 2 < screen.height // 2 else 1
    controls.wayland.send_input(f'motion {x} {y} {screen.width} {screen.height}')
    before = Pixels(session, controls, original).read()
    offset, quiet_since = mark(app), time.monotonic()

    def idle() -> bool | None:
        nonlocal offset, quiet_since
        if re.search(rf'{trace.attach}|{INPUT}|{CONFIGURE}', after(app, offset)):
            offset, quiet_since = mark(app), time.monotonic()
        return True if time.monotonic() - quiet_since >= 0.125 and trace.pending() is None else None

    wait_for(app, 'idle Wayland window before arming skipped acquire', idle, timeout=4)
    trigger = Path(env['PERF_WSI_FAULT_TRIGGER'])
    offset, started = mark(app), now_ms()
    with trigger.open('xb'):
        pass
    try:
        controls.resize(*size)
        source = rf'xdg_toplevel[#@]{trace.toplevel}\.configure\({size[0]}, {size[1]},'
        pattern = rf'{source}[\s\S]*?{OUT_OF_DATE}[\s\S]*?{SWAPCHAIN}[\s\S]*?{trace.attach}[^\n]+[\s\S]*?{trace.commit}'
        recovery = trace_event(app, 'skipped acquire, swapchain recreation and committed buffer', pattern, offset)
        bounds = wait_for(app, 'client bounds after skipped-acquire recovery', lambda: matching_size(controls, size))
        pixels = Pixels(session, controls, bounds)
        overlap = (0, 0, min(original.width, bounds.width), min(original.height, bounds.height))

        def redrawn() -> tuple[Image.Image, int] | None:
            frame = pixels.read()
            changed = changed_pixels(before.crop(overlap), frame.crop(overlap))
            if frame.size == size and frame.getcolors(maxcolors=32) is None and changed >= 100:
                return frame, changed
            return None

        visible, changed = wait_for(app, 'changed editor pixels after the retry', redrawn, timeout=3)
        observed = elapsed(started)
        events = after(app, offset)
        if len(re.findall(CONFIGURE, events[:recovery.end()])) != 1:
            raise RuntimeError('A second configure preceded the recovered commit')
        if re.search(INPUT, events):
            raise RuntimeError('Input intersected the skipped-acquire recovery')
        before.save(output / 'skipped-acquire-before.png')
        visible.save(output / 'skipped-acquire-after.png')
        trace.write(output, 'skipped-acquire', offset)
        return {'wake_source': 'xdg_toplevel.configure → forced VK_ERROR_OUT_OF_DATE_KHR → frame retry',
                'client_size': size, 'observed_ms': observed, 'changed_pixels': changed,
                'fault_observed_ms': round(int(recovery[1]) / 1000 - started, 2),
                'configures_after_recovered_commit': len(re.findall(CONFIGURE, events)) - 1,
                'swapchain_recreated': True, 'buffer_committed': True}
    finally:
        trigger.unlink(missing_ok=True)


@contextmanager
def launched(binary: Path, env: dict, log: Path) -> Iterator[AppRun]:
    source = b'\n'.join((FIXTURES / name).read_bytes() for name in ('wake-app.js', 'wake-probe.js'))
    with NamedTemporaryFile(prefix='wake-app-', suffix='.js', dir=env['HOME']) as bundle:
        bundle.write(source)
        bundle.flush()
        flags = {'TRAME_DESKTOP_BUNDLE': bundle.name, 'TRAME_DESKTOP_TRACE_XTEST': '1',
                 'TRAME_DESKTOP_TRACE_COMMITS': '1', 'WAYLAND_DEBUG': 'client'}
        with original_launch(binary, env | flags, log) as app:
            yield app


def benchmark(args: argparse.Namespace, session: Session, app: AppRun, data: Path, binary: Path, env: dict) -> None:
    if session.wayland is None or not os.environ.get('PERF_RENDER_NODE') or 'DISPLAY' in env:
        raise RuntimeError('Private Wayland with hardware Vulkan is required')
    namespace_attestation(app.process.pid)
    _, api = open_api(app, data)
    isolation(app, env, data, binary)
    board = wait_for(app, 'isolated demo board', lambda: seeded(api))
    target_status = next(row['status'] for row in board['sessions'] if TARGET_TITLE in row['title'])
    column = (row for row in board['sessions'] if row['status'] == target_status)
    card = max(column, key=lambda row: row['last_touched'])
    card_key = f'session-card-{card["id"]}'
    controls = session.wait_for_window()
    if not isinstance(controls, WaylandControls):
        raise RuntimeError('Invalid controls for a Wayland wake check')
    verify_gpu(app.process.pid, 'gpui')
    output = args.output
    trace = SurfaceTrace(app)
    result = {'backend': 'wayland', 'renderer': 'Intel Vulkan', 'isolated': True,
              'binary_sha256': binary_digest(binary), 'seed_sha256': BUNDLE_DIGEST,
              'instrumented_source_sha256': binary_digest(FIXTURES / 'wake-app.js'),
              'probe_sha256': binary_digest(FIXTURES / 'wake-probe.js')}
    with controls:
        controls.focus()
        if matching_size(controls, CLIENT_SIZE) is None:
            controls.resize(*CLIENT_SIZE)
        bounds = wait_for(app, 'fixture window bounds', lambda: matching_size(controls, CLIENT_SIZE))
        pixels = Pixels(session, controls, bounds)
        checks = [
            ('board', lambda: check_board(trace, pixels, api, card, output)),
            ('resize', lambda: check_resize(trace, session, controls, card_key, output)),
            ('scale', lambda: check_scale(trace, session, controls, card_key, output)),
            ('focus', lambda: check_focus(trace, controls, output)),
            ('hidden', lambda: check_hidden(trace, session, controls, api, card, output)),
            ('drag', lambda: check_drag(trace, session, controls, api, card, output)),
            ('ime', lambda: check_ime(trace, session, controls, api, binary, env, output)),
        ]
        if args.fault:
            checks.append(('skipped_acquire', lambda: check_skipped_acquire(trace, session, controls, env, output)))
        for name, run_check in checks:
            try:
                result[name] = run_check()
            except BaseException:
                trace.write(output, f'failed-{name}', 0)
                raise
            save(output, result)
            print(f'Wayland wake {name} passed', flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description='Check wake sources in the private Intel Vulkan Wayland harness.')
    parser.add_argument('backend', choices=('wayland',))
    parser.add_argument('numeric', choices=('C',))
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--fault', action='store_true', help='Force one skipped acquire after the common checks')
    args = parser.parse_args()
    if not os.environ.get('PERF_RENDER_NODE'):
        parser.error('Paired wake trials require hardware Vulkan')
    args.calibrate = False
    compare_gpui.benchmark = benchmark
    compare_gpui.launched = launched
    try:
        original_run(args)
    finally:
        (args.output / 'failed-app.log').unlink(missing_ok=True)


if __name__ == '__main__':
    main()
