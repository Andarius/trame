import argparse
import json
import math
import re
import statistics
from collections import Counter, defaultdict
from pathlib import Path

from provenance import test_result

RENDERERS = {'hardware': 'Intel Vulkan', 'llvmpipe': 'llvmpipe'}
MEASURES = {'terminal_echo_ms': 'Terminal echo (ms)', 'typing_ms': 'Typing (ms)', 'drawer_ms': 'Drawer (ms)',
            'board_ms': 'First populated board (ms)', 'cpu_percent': 'Idle CPU (% of one core)',
            'main_switches_per_10s': 'Main thread switches / 10 s', 'pss_mib': 'App PSS (MiB)'}
STARTUP_MEASURES = {
    'board_ms': 'First populated board',
    'seeded_api_ms': 'Seeded board API',
    'seeded_to_pixels_ms': 'Seeded API to populated pixels',
    'first_present_ms': 'First successful Vulkan present',
    'last_swapchain_before_present_ms': 'Last swapchain created before first present',
    'window_observed_ms': 'Window observed by harness',
}
FULL_SAMPLE_COUNTS = {'terminal_echo': 24, 'typing': 100, 'drawer': 5}
PRESENT_MODES = {'IMMEDIATE', 'MAILBOX', 'FIFO', 'FIFO_RELAXED'}
POLL_TIMINGS = ('fixture_write_ms', 'poll_request_ms', 'poll_response_ms', 'board_delivered_ms')
POLL_SOURCE = 'workspace timer → conditional GET /api/board (HTTP 200)'
WAKE_TIMINGS = {
    'board': (*POLL_TIMINGS, 'attach_observed_ms', 'pixels_observed_ms', 'poll_response_to_pixels_ms'),
    'resize': ('observed_ms',), 'scale': ('observed_ms',),
    'focus.leave': ('observed_ms',), 'focus.enter': ('observed_ms',),
    'hidden': ('minimum_pending_while_hidden_ms', 'restore_observed_ms'),
    'hidden.hidden_update': POLL_TIMINGS,
    'drag': ('observed_ms',), 'ime': ('observed_ms',),
    'skipped_acquire': ('fault_observed_ms', 'observed_ms'),
}


def distribution(values: list[float]) -> dict[str, float]:
    return {'p50': statistics.median(values), 'p95': sorted(values)[math.ceil(.95 * len(values)) - 1]}


def mapping_group(name: str) -> str:
    if 'libLLVM' in name or 'libvulkan_lvp' in name:
        return 'software Vulkan and LLVM'
    if 'libvulkan' in name:
        return 'Vulkan loader and other drivers'
    if '/fonts/' in name or name.endswith(('.ttf', '.otf', '.ttc')):
        return 'font files'
    if name in ('[heap]', '[anonymous]'):
        return name
    if 'memfd:' in name:
        return 'memfd'
    if name.endswith(('/trame-desktop', '/nitro-linux')):
        return 'executable'
    return 'other mappings'


def summarize(directory: Path) -> dict:
    trials = [json.loads((directory / f'trial-{n}.json').read_text()) for n in range(1, 4)]
    return summarize_trials(trials, directory, hardware=directory.parent.name == 'hardware')


def summarize_trials(trials: list[dict], directory: Path, *, hardware: bool) -> dict:
    if len({r['binary_sha256'] for r in trials}) != 1:
        raise ValueError(f'Mixed executables in {directory}')
    series = defaultdict(list)
    per_trial = defaultdict(list)
    memory = defaultdict(list)
    for trial in trials:
        if not (trial['clean_shutdown'] and trial['board_sessions'] == 7 and trial['backend'] == 'wayland'):
            raise ValueError(f'Incomplete trial in {directory}')
        compositor = 'GL renderer: Mesa Intel' if hardware else 'Creating pixman'
        if not any(compositor in line for line in trial['compositor']):
            raise ValueError(f'Unexpected compositor in {directory}')
        if hardware and trial['product'] == 'gpui':
            clients = trial['idle']['memory']['drm_fdinfo']
            if not any(int(fd.get('drm-engine-render', '0 ns').split()[0]) > 0 for fd in clients):
                raise ValueError(f'No hardware render activity in {directory}')
        for field, count in FULL_SAMPLE_COUNTS.items():
            samples = trial[field]['samples_ms']
            if len(samples) != count:
                raise ValueError(f'Incomplete {field} in {directory}')
            for sample in samples:
                measurement(sample, field)
            series[field + '_ms'].extend(samples)
            per_trial[field + '_ms'].append(statistics.median(samples))
        series['board_ms'].append(trial['first_populated_board_ms'])
        idle = trial['idle']
        switches = sum(idle['main_thread_after'][key] - value for key, value in idle['main_thread_before'].items())
        series['main_switches_per_10s'].append(switches * 10 / idle['seconds'])
        series['cpu_percent'].append(idle['excluding_postgres']['cpu_percent_one_core'])
        series['pss_mib'].append(idle['excluding_postgres']['pss_kib'] / 1024)
        groups = defaultdict(float)
        for name, kib in idle['memory']['pss_kib_by_mapping'].items():
            groups[mapping_group(name)] += kib / 1024
        clients = {fd['drm-client-id']: fd for fd in idle['memory']['drm_fdinfo']}
        for fd in clients.values():
            for key, value in fd.items():
                if key.startswith('drm-resident-') and value != '0':
                    kib, unit = value.split()
                    if unit != 'KiB':
                        raise ValueError(f'Unexpected units for {key}: {value}')
                    groups['DRM resident (separate accounting)'] += int(kib) / 1024
        for key, value in groups.items():
            memory[key].append(value)
    return {
        'binary_sha256': trials[0]['binary_sha256'],
        'metrics': {key: distribution(values) for key, values in series.items()},
        'trial_medians_ms': dict(per_trial),
        'memory_mib': {key: distribution(values) for key, values in memory.items()},
    }


def allocations(directory: Path) -> dict:
    samples = defaultdict(list)
    for index in range(1, 4):
        result = json.loads((directory / f'trial-{index}.json').read_text())
        heap = dict(field.split('=', 1) for field in result['idle_heap_samples'][-1].split()[2:])
        for key in ('heap_size', 'allocated_bytes', 'external_bytes'):
            samples['hermes_' + key].append(int(heap[key]) / 2**20)
        textures = {}
        for event in result['allocation_events']:
            fields = dict(field.split('=', 1) for field in event.split()[2:])
            if fields['op'] == 'destroy':
                del textures[fields['id']]
            else:
                textures[fields['id']] = fields
        by_kind = defaultdict(int)
        for texture in textures.values():
            by_kind[texture['kind']] += math.prod(int(texture[field]) for field in
                                                  ('width', 'height', 'samples', 'bytes_per_texel'))
        for kind, size in by_kind.items():
            samples[kind].append(size / 2**20)
    return {key: distribution(values) for key, values in samples.items()}


def cell(value: dict) -> str:
    return f"{value['p50']:.2f} / {value['p95']:.2f}"


def markdown(results: dict) -> str:
    lines = ['# Wayland measurements', '', 'Each cell shows p50 / p95.', '']
    for renderer, label in RENDERERS.items():
        lines += [f'## {label}', '', '| Measure | GPUI before | GPUI after | Nitro |', '|---|---:|---:|---:|']
        for key, name in MEASURES.items():
            values = [cell(results[renderer][case]['metrics'][key]) for case in ('before', 'after', 'nitro')]
            lines.append('| ' + ' | '.join([name, *values]) + ' |')
        paired = results['paired_board_ms'][renderer]
        lines += [f"| First board, six alternating pairs (ms) | {cell(paired['before'])} | {cell(paired['after'])} | — |", '']
    lines += ['## Intel memory profile', '', '| Main process mapping or allocation | MiB |', '|---|---:|']
    for subset in [results['hardware']['after']['memory_mib'], results['instrumented_board_mib']]:
        lines.extend(f'| {key} | {cell(value)} |' for key, value in subset.items())
    return '\n'.join(lines)


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding='utf-8'))


def require_files(directory: Path, pattern: str, expected: set[str]) -> None:
    observed = {path.name for path in directory.glob(pattern)}
    if observed != expected:
        raise ValueError(f'Unexpected trial set in {directory}: missing {sorted(expected - observed)}, '
                         f'extra {sorted(observed - expected)}')


def valid_digest(value: str, digits: int = 64) -> bool:
    return isinstance(value, str) and re.fullmatch(rf'[0-9a-f]{{{digits}}}', value) is not None


def build_metadata(path: Path) -> dict:
    build = read_json(path)
    if (build['exit_code'] != 0 or build['command'][:2] != ['cargo', 'build']
            or not {'--locked', '--release'} <= set(build['command'])
            or not valid_digest(build['git_revision'], 40)
            or not all(valid_digest(build[key]) for key in ('binary_sha256', 'js_sha256', 'hbc_sha256',
                                                           'cargo_lock_sha256'))):
        raise ValueError(f'Invalid build provenance in {path}')
    messages = [json.loads(line) for line in (path.parent / build['log']).read_text().splitlines()
                if line.startswith('{"reason":')]
    artifacts = [row for row in messages if row['reason'] == 'compiler-artifact']
    if (len(artifacts) != 1 or artifacts[0]['executable'] != build['executable']
            or artifacts[0]['features'] != build['features'] or artifacts[0]['target']['name'] != 'trame-desktop'
            or not any(row['reason'] == 'build-finished' and row['success'] is True for row in messages)):
        raise ValueError(f'Cargo artifact is missing or differs from {path}')
    return {key: build[key] for key in ('git_revision', 'binary_sha256', 'js_sha256', 'hbc_sha256', 'cargo_lock_sha256')}


def check_metadata(path: Path, build: dict) -> dict:
    checks = read_json(path)
    results = test_result((path.parent / checks['log']).read_text())
    if (checks['exit_code'] != 0 or checks['command'][:2] != ['cargo', 'test'] or '--locked' not in checks['command']
            or any(checks[key] != build[key] for key in ('git_revision', 'cargo_lock_sha256'))
            or any(checks[key] != value for key, value in results.items())
            or not any(suite['passed'] for suite in results['suites'])
            or any(suite['status'] != 'ok' or suite['failed'] for suite in results['suites'])):
        raise ValueError(f'Cargo test result is incomplete or differs from {path}')
    return results


def measurement(value: float, key: str) -> float:
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ValueError(f'Invalid measurement for {key}: {value!r}')
    return value


def startup_timings(trial: dict) -> tuple[dict, str | None]:
    board = measurement(trial['first_populated_board_ms'], 'populated board')
    seeded = measurement(trial['seeded_api_observed_ms'], 'seeded API')
    if seeded > board:
        raise ValueError('Populated board observed before seeded API')
    timings = {'board_ms': board, 'seeded_api_ms': seeded, 'seeded_to_pixels_ms': board - seeded}
    if trial['product'] != 'gpui':
        return timings, None
    present = measurement(trial['first_present_ms'], 'first present')
    window = measurement(trial['window_observed_ms'], 'observed window')
    swaps = [(measurement(row['created_ms'], 'swapchain'), row['present_mode']) for row in trial['swapchains']]
    before_present = [row for row in swaps if row[0] <= present]
    if (not before_present or not all(mode in PRESENT_MODES for _, mode in swaps)
            or swaps != sorted(swaps, key=lambda row: row[0]) or max(window, present) > board
            or type(trial['harness_resized']) is not bool):
        raise ValueError('Invalid ordered GPUI window or Vulkan presentation evidence')
    last_swap, last_mode = before_present[-1]
    timings.update(first_present_ms=present, last_swapchain_before_present_ms=last_swap, window_observed_ms=window)
    return timings, last_mode


def distributions(rows: list[dict]) -> dict:
    return {key: distribution([row[key] for row in rows]) for key in rows[0]}


def full_case(trials: list[dict], directory: Path, renderer: str, product: str, seed: str,
              binary: str, *, timed: bool = True) -> tuple[dict, list[dict]]:
    driver = 'intel' if renderer == 'hardware' else 'lvp'
    for row in trials:
        if (row['product'] != product or row['binary_sha256'] != binary or row['bundle_sha256'] != seed
                or row['clean_shutdown'] is not True or row['pixel_capture'] != 'Wayland wlr-screencopy'
                or row['startup_method'] != 'seeded-card-title-pixels-v1'):
            raise ValueError(f'Unexpected trial provenance or startup detector in {directory}')
        if product == 'gpui' and not any(name.endswith(f'/libvulkan_{driver}.so')
                                         for name in row['renderer']['pss_kib_by_mapping']):
            raise ValueError(f'Missing expected Vulkan driver in {directory}')
    result = summarize_trials(trials, directory, hardware=renderer == 'hardware')
    if not timed:
        return result, []
    timings, modes = zip(*(startup_timings(row) for row in trials))
    result['startup_ms'] = distributions(list(timings))
    if product == 'gpui':
        result['last_swapchain_modes_before_present'] = dict(sorted(Counter(modes).items()))
        result['harness_resized_trials'] = sum(row['harness_resized'] for row in trials)
    return result, list(timings)


def current_trials(directory: Path) -> list[dict]:
    names = [f'trial-{index}.json' for index in range(1, 4)]
    require_files(directory, 'trial-*.json', set(names))
    return [read_json(directory / name) for name in names]


def interleaved_cases(directory: Path, renderer: str, seed: str, builds: dict,
                      control: str, candidate: str) -> dict:
    sides = {control: 'before', candidate: 'after'}
    names = {case: [f'pair-{index}-{side}.json' for index in range(1, 7)] for case, side in sides.items()}
    require_files(directory, 'pair-*.json', set(names[control] + names[candidate]))
    details, timings = {}, {}
    for case, files in names.items():
        rows = [read_json(directory / name) for name in files]
        details[case], timings[case] = full_case(rows, directory, renderer, 'gpui', seed,
                                                builds[case]['binary_sha256'])
    differences = [{key: new[key] - old[key] for key in old}
                   for old, new in zip(timings[control], timings[candidate], strict=True)]
    return details | {'paired_difference_ms': distributions(differences)}


def traced_first_frames(directory: Path, builds: dict, seed: str) -> dict:
    phases = {}
    for case, side in (('before', 'before'), ('reviewed', 'after')):
        values = []
        for pair in range(1, 7):
            row = read_json(directory / f'pair-{pair}-{side}.json')
            if (not row['clean_shutdown'] or row['binary_sha256'] != builds[case]['binary_sha256']
                    or row['bundle_sha256'] != seed or row['board_sessions'] != 7):
                raise ValueError(f'Unexpected startup trace in pair {pair} {case}')
            trace = row['startup_trace']
            protocol, gpu = trace['since_configure_ms'], trace['since_exec_ms']
            stages = {
                'configure_to_ack': protocol['ack'], 'configure_to_frame_request': protocol['frame_request'],
                'configure_to_buffer_attach': protocol['buffer_attach'],
                'configure_to_callback_done': protocol['callback_done'],
                'exec_to_acquire': gpu['acquire_begin'], 'acquire': gpu['acquire_end'] - gpu['acquire_begin'],
                'record_commands': gpu['submit_begin'] - gpu['acquire_end'],
                'queue_submit': gpu['submit_end'] - gpu['submit_begin'],
                'submit_to_present': gpu['present_begin'] - gpu['submit_end'],
                'queue_present': gpu['first_present'] - gpu['present_begin'], 'draw_calls': trace['draw_calls'],
            }
            values.append({key: measurement(value, key) for key, value in stages.items()})
        phases[case] = distributions(values)
    return phases


def wake_case(rows: list[dict], *, recovery: bool) -> dict:
    summaries = {}
    for event, fields in WAKE_TIMINGS.items():
        if event == 'skipped_acquire' and not recovery:
            continue
        samples, sources = [], set()
        for row in rows:
            observation = row
            for key in event.split('.'):
                observation = observation[key]
            source = observation['wake_source']
            timings = {key: measurement(observation[key], f'{event}.{key}') for key in fields}
            if event in ('board', 'hidden.hidden_update'):
                ordered = [timings[key] for key in POLL_TIMINGS]
                if source != POLL_SOURCE or ordered != sorted(ordered):
                    raise ValueError(f'Missing workspace timer poll evidence for {event}')
            if event == 'board':
                delay = timings['pixels_observed_ms'] - timings['poll_response_ms']
                if (not timings['board_delivered_ms'] <= timings['attach_observed_ms'] <= timings['pixels_observed_ms']
                        or not math.isclose(delay, timings['poll_response_to_pixels_ms'], abs_tol=0.02)
                        or observation['changed_pixels'] < 100):
                    raise ValueError('Board poll did not precede the observed pixels')
            if event == 'skipped_acquire':
                if (observation['swapchain_recreated'] is not True or observation['buffer_committed'] is not True
                        or observation['changed_pixels'] < 100):
                    raise ValueError('Skipped acquire is missing recovery evidence')
                timings['fault_to_pixels_ms'] = measurement(timings['observed_ms'] - timings['fault_observed_ms'], event)
            sources.add(source)
            samples.append(timings)
        if len(sources) != 1 or not next(iter(sources)):
            raise ValueError(f'Inconsistent wake source for {event}')
        summaries[event] = {'source': next(iter(sources)), 'timings_ms': distributions(samples)}
    return summaries


def wake_pairs(directory: Path, builds: dict, seed: str) -> dict:
    names = {case: [f'wake-{index}-{side}' for index in range(1, 4)]
             for case, side in (('before', 'before'), ('current', 'after'))}
    require_files(directory, 'wake-*', set(names['before'] + names['current']))
    probes = set()
    result = {}
    for case, files in names.items():
        build = builds[case]
        recovery = case == 'current'
        rows = [read_json(directory / name / 'metrics.json') for name in files]
        for row in rows:
            if (row['clean_shutdown'] is not True or row['isolated'] is not True or row['backend'] != 'wayland'
                    or row['renderer'] != 'Intel Vulkan' or row['binary_sha256'] != build['binary_sha256']
                    or row['seed_sha256'] != seed or row['instrumented_source_sha256'] != build['js_sha256']
                    or not valid_digest(row['probe_sha256']) or ('skipped_acquire' in row) != recovery):
                raise ValueError(f'Unexpected wake provenance for {case}')
            probes.add(row['probe_sha256'])
        result[case] = wake_case(rows, recovery=recovery)
    if len(probes) != 1:
        raise ValueError('Wake runs used different probes')
    if any(result['before'][event]['source'] != result['current'][event]['source'] for event in result['before']):
        raise ValueError('Wake source differs between before and current')
    return result | {'probe_sha256': next(iter(probes))}


def round_summary(root: Path) -> dict:
    builds = {case: build_metadata(path) for case, path in {
        'before': root / 'builds/before/build.json', 'reviewed': root / 'builds/reviewed/build.json',
        'current': root / 'build.json',
    }.items()}
    if (len({row['binary_sha256'] for row in builds.values()}) != len(builds)
            or len({row['git_revision'] for row in builds.values()}) != len(builds)
            or len({(row['js_sha256'], row['hbc_sha256']) for row in builds.values()}) != 1):
        raise ValueError('Expected distinct builds with matching embedded JS and bytecode')
    checks = check_metadata(root / 'checks.json', builds['current'])
    nitro = current_trials(root / 'final/nitro')
    seed, nitro_binary, bytecode = (nitro[0][key] for key in ('bundle_sha256', 'binary_sha256', 'bytecode_sha256'))
    if not all(valid_digest(value) for value in (seed, nitro_binary, bytecode)):
        raise ValueError('Invalid Nitro binary, bytecode or seed digest')
    initial, interleaved, final = {}, {}, {}
    for renderer in RENDERERS:
        blocked = {case: summarize(root / renderer / case)['metrics']['board_ms'] for case in ('before', 'after')}
        initial[renderer] = blocked | {'after_minus_before': {
            key: blocked['after'][key] - blocked['before'][key] for key in ('p50', 'p95')
        }}
        interleaved[renderer] = interleaved_cases(root / 'interleaved' / renderer, renderer, seed, builds,
                                                  'before', 'reviewed')
        directory = root / 'final' / renderer
        current, _ = full_case(current_trials(directory), directory, renderer, 'gpui', seed,
                               builds['current']['binary_sha256'])
        hardware = renderer == 'hardware'
        nitro_dir = root / ('final/nitro' if hardware else 'llvmpipe/nitro')
        rows = nitro if hardware else current_trials(nitro_dir)
        if any(row['bytecode_sha256'] != bytecode for row in rows):
            raise ValueError(f'Nitro bytecode differs in {nitro_dir}')
        reference, _ = full_case(rows, nitro_dir, renderer, 'nitro', seed, nitro_binary, timed=hardware)
        final[renderer] = {'current': current, 'nitro': reference}
    return {'builds': builds, 'cargo_tests': checks, 'seed_sha256': seed, 'nitro_bytecode_sha256': bytecode,
            'historical_blocked_board_ms': initial, 'interleaved': interleaved, 'final': final,
            'first_frame': traced_first_frames(root / 'first-frame', builds, seed),
            'clicks': interleaved_cases(root / 'click-pairs', 'hardware', seed, builds, 'reviewed', 'current'),
            'wake': wake_pairs(root / 'wake-pairs', builds, seed)}


def table(columns: tuple[str, ...], rows: list[tuple[str, ...]]) -> list[str]:
    row_lines = ['| ' + ' | '.join(values) + ' |' for values in (columns, *rows)]
    row_lines.insert(1, '|---|' + '---:|' * (len(columns) - 1))
    return row_lines + ['']


def round_markdown(results: dict) -> str:
    lines = ['# Wayland follow-up measurements', '', 'Each cell shows p50 / nearest-rank p95.', '',
             '## Historical blocked startup trials', '',
             'Three complete trials per revision. The last column subtracts the two aggregate quantiles.', '']
    lines += table(('Renderer', 'GPUI before (ms)', 'GPUI after (ms)', 'After minus before (ms)'), [
        (label, *(cell(results['historical_blocked_board_ms'][renderer][key])
                  for key in ('before', 'after', 'after_minus_before')))
        for renderer, label in RENDERERS.items()
    ])
    for renderer, label in RENDERERS.items():
        paired = results['interleaved'][renderer]
        final = results['final'][renderer]
        lines += [f'## {label}', '', '### Complete trials', '',
                  'Before and reviewed used six alternating pairs. Current GPUI used three later runs. '
                  'Nitro typing uses a separate detector.', '']
        cases = (paired['before'], paired['reviewed'], final['current'], final['nitro'])
        lines += table(('Measure', 'GPUI before', 'GPUI reviewed', 'GPUI current', 'Nitro'), [
            (name, *(cell(case['metrics'][key]) for case in cases)) for key, name in MEASURES.items()
        ])
        lines += ['### Paired startup and later trials', '',
                  'Each paired difference subtracts before from reviewed within the same pair. '
                  'Vulkan timestamps are relative to process execution. The software Nitro trials predate the added timing probes.',
                  '']
        lines += table(('Measure (ms)', 'GPUI before', 'GPUI reviewed', 'Paired difference', 'GPUI current', 'Nitro'), [
            (name, cell(paired['before']['startup_ms'][key]), cell(paired['reviewed']['startup_ms'][key]),
             cell(paired['paired_difference_ms'][key]), cell(final['current']['startup_ms'][key]),
             cell(final['nitro']['startup_ms'][key]) if key in final['nitro'].get('startup_ms', {}) else '—')
            for key, name in STARTUP_MEASURES.items()
        ])
        lines += table(('GPUI cohort', 'Last swapchain mode before first present', 'Harness resized'), [
            (name, ', '.join(f'{mode} × {count}' for mode, count in case['last_swapchain_modes_before_present'].items()),
             str(case['harness_resized_trials']))
            for name, case in zip(('Before', 'Reviewed', 'Current'), cases[:3], strict=True)
        ])
    lines += ['## Software Vulkan first frame', '',
              'Six additional startup pairs with Wayland protocol and Vulkan tracing. Durations are in ms.', '']
    phases = results['first_frame']
    lines += table(('First-frame phase', 'GPUI before', 'GPUI reviewed'), [
        (key.replace('_', ' '), cell(phases['before'][key]), cell(phases['reviewed'][key]))
        for key in phases['before']
    ])
    clicks = results['clicks']
    lines += ['## Intel click comparison', '',
              'Six additional alternating full pairs compare the reviewed and fixed executables. '
              'Each side contributes 30 drawer opens.', '']
    lines += table(('Measure', 'GPUI reviewed', 'GPUI current'), [
        (MEASURES[key], cell(clicks['reviewed']['metrics'][key]), cell(clicks['current']['metrics'][key]))
        for key in ('drawer_ms', 'terminal_echo_ms', 'typing_ms', 'board_ms')
    ])
    lines += ['## Intel wake checks', '', 'Three paired trials. Forced acquire failure was exercised on current GPUI.', '']
    wake = results['wake']
    lines += table(('Check', 'Source', 'Measure (ms)', 'GPUI before', 'GPUI current'), [
        (event.replace('.', ' / ').replace('_', ' ') if index == 0 else '',
         result['source'] if index == 0 else '', key.removesuffix('_ms').replace('_', ' '),
         cell(wake['before'][event]['timings_ms'][key]) if event in wake['before'] else '—', cell(timing))
        for event, result in wake['current'].items()
        for index, (key, timing) in enumerate(result['timings_ms'].items())
    ])
    return '\n'.join(lines).rstrip()


def main() -> None:
    parser = argparse.ArgumentParser(description='Summarize private Wayland trials.')
    parser.add_argument('root', type=Path)
    parser.add_argument('--markdown', action='store_true')
    parser.add_argument('--round', action='store_true', help='Summarize the Wayland follow-up measurements')
    args = parser.parse_args()
    root = args.root
    if args.round:
        results = round_summary(root)
        print(round_markdown(results) if args.markdown else json.dumps(results, indent=2))
        return
    results = {renderer: {case: summarize(root / renderer / case) for case in ('before', 'after', 'nitro')}
               for renderer in ('hardware', 'llvmpipe')}
    results['instrumented_board_mib'] = allocations(root / 'allocations')
    paired = {}
    for renderer in ('hardware', 'llvmpipe'):
        paired[renderer] = {}
        for case in ('before', 'after'):
            timings = []
            for index in range(1, 7):
                trial = json.loads((root / 'startup' / renderer / f'pair-{index}-{case}.json').read_text())
                if (not trial['clean_shutdown'] or trial['board_sessions'] != 7
                        or trial['binary_sha256'] != results[renderer][case]['binary_sha256']):
                    raise ValueError(f'Incomplete startup pair {index} for {renderer} {case}')
                timings.append(trial['first_populated_board_ms'])
            paired[renderer][case] = distribution(timings)
    results['paired_board_ms'] = paired
    print(markdown(results) if args.markdown else json.dumps(results, indent=2))


if __name__ == '__main__':
    main()
