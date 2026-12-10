import json
import time

import compare_gpui
from compare_measure import save

board_benchmark = compare_gpui.benchmark


def profile(args, session, app, data, binary, env) -> None:
    board_benchmark(args, session, app, data, binary, env)
    offset = app.log.stat().st_size
    time.sleep(8)
    with app.log.open('rb') as stream:
        startup = stream.read(offset).decode(errors='replace')
        idle = stream.read().decode(errors='replace')
    result = json.loads((args.output / 'metrics.json').read_text())
    result['allocation_events'] = [line for line in (startup + idle).splitlines() if line.startswith('wayland_memory gpu ')]
    result['idle_heap_samples'] = [line for line in idle.splitlines() if line.startswith('wayland_memory hermes ')]
    if not result['idle_heap_samples'] or not result['allocation_events']:
        raise RuntimeError('Expected an instrumented allocation-profile build')
    save(args.output, result)


if __name__ == '__main__':
    compare_gpui.benchmark = profile
    compare_gpui.main()
