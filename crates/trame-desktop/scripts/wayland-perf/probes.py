import os
import re
from collections import Counter
from pathlib import Path


def foreground(pid: int) -> dict[str, int]:
    status = Path(f'/proc/{pid}/status').read_text()
    return {key: int(count) for key, count in re.findall(r'^(\w*ctxt_switches):\s+(\d+)', status, re.M)}


def resident(pid: int) -> dict:
    process = Path(f'/proc/{pid}')
    mappings = Counter()
    name = ''
    for line in (process / 'smaps').read_text().splitlines():
        if re.match(r'^[0-9a-f]+-', line):
            fields = line.split(maxsplit=5)
            name = fields[5] if len(fields) == 6 else '[anonymous]'
        elif line.startswith('Pss:'):
            mappings[name] += int(line.split()[1])
    drm = []
    for path in (process / 'fdinfo').iterdir():
        try:
            fields = dict(line.split(':', 1) for line in path.read_text().splitlines() if line.startswith('drm-'))
        except FileNotFoundError:
            continue
        if fields:
            drm.append({key: value.strip() for key, value in fields.items()})
    return {'pss_kib_by_mapping': dict(mappings), 'drm_fdinfo': drm}


def verify_gpu(pid: int, product: str) -> dict:
    data = resident(pid)
    if product == 'gpui':
        driver = 'intel' if os.environ.get('PERF_RENDER_NODE') else 'lvp'
        if not any(f'libvulkan_{driver}.so' in name for name in data['pss_kib_by_mapping']):
            raise RuntimeError(f'Missing expected Vulkan driver {driver}')
        if driver == 'intel' and not data['drm_fdinfo']:
            raise RuntimeError('No DRM client in hardware GPUI process')
    return data


def presentation(log: Path) -> dict:
    trace = log.read_text(errors='replace')
    started = re.search(r'^EXEC_US (\d+)$', trace, re.M)
    swaps = re.findall(r'^M9_SWAPCHAIN (\d+) (\d+)$', trace, re.M)
    frame = re.search(r'^M9_FIRST_PRESENT (\d+)$', trace, re.M)
    if not started or not swaps or not frame:
        raise RuntimeError('Missing Vulkan swapchain or first successful presentation observation')
    modes = {0: 'IMMEDIATE', 1: 'MAILBOX', 2: 'FIFO', 3: 'FIFO_RELAXED'}
    origin = int(started[1])
    stages = startup_trace(trace, origin) if 'M9_ACQUIRE_BEGIN' in trace else {}
    return {
        **stages,
        'swapchains': [{'created_ms': (int(tick) - origin) / 1000, 'present_mode': modes[int(mode)]}
                       for tick, mode in swaps],
        'first_present_ms': (int(frame[1]) - origin) / 1000,
    }


def startup_trace(trace: str, origin_us: int) -> dict:
    surface = re.search(r'get_xdg_surface\(new id xdg_surface[#@](\d+), wl_surface[#@](\d+)\)', trace)
    if not surface:
        raise RuntimeError('Missing XDG surface creation')
    role, wl_surface = surface.groups()
    stamp = r'^\[(\d\d):(\d\d):(\d\d\.\d+)\]'

    def protocol(pattern: str, stream: str = trace) -> tuple[float, str]:
        row = re.search(stamp + r'[^\n]*?' + pattern + r'[^\n]*', stream, re.M)
        if not row:
            raise RuntimeError(f'Missing startup protocol event: {pattern}')
        seconds = int(row[1]) * 3600 + int(row[2]) * 60 + float(row[3])
        return seconds, row[0]

    protocol_phases = {
        'configure': rf'xdg_surface[#@]{role}\.configure\(',
        'ack': rf'xdg_surface[#@]{role}\.ack_configure\(',
        'frame_request': rf'wl_surface[#@]{wl_surface}\.frame\(',
        'buffer_attach': rf'wl_surface[#@]{wl_surface}\.attach\(wl_buffer',
    }
    samples = {key: protocol(pattern) for key, pattern in protocol_phases.items()}
    request = samples['frame_request'][1]
    callback = re.search(r'new id wl_callback[#@](\d+)', request)
    if not callback:
        raise RuntimeError('Missing first surface frame callback ID')
    remaining = trace[trace.index(request) + len(request):]
    samples['callback_done'] = protocol(rf'wl_callback[#@]{callback[1]}\.done\(', remaining)
    configure = samples['configure'][0]
    elapsed = {key: round(((tick - configure) % 86400) * 1000, 3) for key, (tick, _) in samples.items()}
    phases = {}
    for key in ('ACQUIRE_BEGIN', 'ACQUIRE_END', 'PRESENT_BEGIN', 'FIRST_PRESENT'):
        match = re.search(rf'^M9_{key} (\d+)$', trace, re.M)
        if not match:
            raise RuntimeError(f'Missing Vulkan startup phase {key}')
        phases[key.lower()] = (int(match[1]) - origin_us) / 1000
    submit = re.search(r'^M9_SUBMIT_BEGIN (\d+) (\d+)$', trace, re.M)
    submitted = re.search(r'^M9_SUBMIT_END (\d+)$', trace, re.M)
    if not submit or not submitted:
        raise RuntimeError('Missing first queue submission')
    phases.update(submit_begin=(int(submit[1]) - origin_us) / 1000, submit_end=(int(submitted[1]) - origin_us) / 1000)
    return {'startup_trace': {'since_configure_ms': elapsed, 'since_exec_ms': phases, 'draw_calls': int(submit[2]),
                              'protocol': [line for _, line in samples.values()]}}
