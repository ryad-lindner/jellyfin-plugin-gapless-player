"""Gapless playback check in a real browser.

Generates an album from one continuous signal cut into FLAC tracks, plays it
through the client bundle in headless Firefox into a PulseAudio null sink, and
records the sink. The left channel is a tone: inserted silence and waveform
jumps show there. The right channel is noise and serves as a timeline:
windows of the recording are located in the generated noise, so audio that is
skipped or delayed shows as a step in the offset between the two, whatever its
length (a tone hides skips of whole periods). The noise also gives the files a
realistic FLAC bitrate.

Each case sets the sink rate and the player's output route; a sink rate that
differs from the album's makes the player switch its AudioContext to the album
rate, as on a 192 kHz desktop. The control cases play albums with a known gap
or a known skip and pass only if exactly that is found, which proves the
recording can show one. Exits 1 if any case fails.
"""

import argparse
import contextlib
import functools
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import wave
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from scipy.signal import resample_poly

ALBUM_RATE = 44_100
TONE_HZ = 440.0
TONE_AMPLITUDE = 0.5
NOISE_AMPLITUDE = 0.3
# The tone crosses zero briefly; only longer quiet runs are silence.
MIN_SILENCE_SEC = 0.001
# A sample step this many times the tone's steepest slope is a discontinuity.
JUMP_FACTOR = 3.0
# Resampler ramps at the start and end of the recording are not glitches.
EDGE_SEC = 0.05
MERGE_SEC = 0.005
BOUNDARY_WINDOW_SEC = 0.25
# Timeline tracking: correlation windows, the lag searched around the last
# offset, the lag searched after losing it, the unmatched windows after which
# the whole timeline is searched, and the smallest offset step reported (in
# recording samples: above the lag jitter, below one album sample at 192 kHz).
WINDOW_SEC = 0.02
HOP_SEC = 0.01
SEARCH_SEC = 0.03
WIDE_SEARCH_SEC = 0.5
FULL_SEARCH_AFTER = 5
# Each full search costs seconds; a recording that matches nowhere must still finish.
MAX_FULL_SEARCHES = 3
MIN_STEP_SAMPLES = 2
# Normalized correlation below this means the window is not the album's noise.
MIN_MATCH = 0.5
LENGTH_TOLERANCE_SEC = 0.005
CONTROL_SEC = 0.05
E2E_DIR = Path(__file__).resolve().parent


@dataclass
class Case:
    rate: int
    direct: bool
    control: str | None = None


CASES = {
    'control-gap': Case(192_000, False, control='gap'),
    'control-skip': Case(192_000, False, control='skip'),
    'element-192k': Case(192_000, False),
    'direct-192k': Case(192_000, True),
    'element-44k': Case(44_100, False),
}


@dataclass
class Glitch:
    start: float
    duration: float
    kind: str
    # Audio skipped (or delayed) at a timeline step, in seconds.
    step: float = 0.0


@dataclass
class Album:
    tracks: list[dict]
    # The right channel as it would play without the control's skip.
    timeline: np.ndarray


Event = tuple[int, int, str, int]  # start, length, kind, step (samples)


def _merge(events: list[Event], rate: int) -> list[list]:
    events.sort()
    merged: list[list] = []
    merge = int(MERGE_SEC * rate)
    for start, length, kind, step in events:
        if merged and start <= merged[-1][0] + merged[-1][1] + merge:
            last = merged[-1]
            last[1] = max(last[1], start + length - last[0])
            if kind not in last[2]:
                last[2].append(kind)
            last[3] = max(last[3], step)
        else:
            merged.append([start, length, [kind], step])
    return merged


def _offset_steps(noise: np.ndarray, timeline: np.ndarray, lo: int, hi: int, onset: int, rate: int) -> list[Event]:
    """
    Locates windows of the recorded noise in the timeline and reports offset
    steps, and runs of windows that match nowhere (a single one straddles a step).
    """
    window, hop = int(WINDOW_SEC * rate), int(HOP_SEC * rate)
    narrow, wide = int(SEARCH_SEC * rate), int(WIDE_SEARCH_SEC * rate)
    ref_power = float(np.mean(timeline ** 2))

    def locate(pos: int, segment: np.ndarray, energy: float, offset: int, search: int) -> int | None:
        first = max(0, pos - offset - search)
        last = min(len(timeline), pos - offset + search + window)
        if last - first < window:
            return None
        reference = timeline[first:last]
        size = 1 << int(np.ceil(np.log2(len(reference) + window)))
        corr = np.fft.irfft(np.fft.rfft(reference, size) * np.conj(np.fft.rfft(segment, size)), size)
        corr = corr[:len(reference) - window + 1]
        lag = int(np.argmax(corr))
        if corr[lag] / np.sqrt(energy * window * ref_power) < MIN_MATCH:
            return None
        return pos - (first + lag)

    full_size = 1 << int(np.ceil(np.log2(len(timeline) + window)))
    full_spectrum: list[np.ndarray] = []
    full_searches = 0

    def locate_anywhere(pos: int, segment: np.ndarray, energy: float) -> int | None:
        if not full_spectrum:
            full_spectrum.append(np.fft.rfft(timeline, full_size))
        corr = np.fft.irfft(full_spectrum[0] * np.conj(np.fft.rfft(segment, full_size)), full_size)
        corr = corr[:len(timeline) - window + 1]
        lag = int(np.argmax(corr))
        if corr[lag] / np.sqrt(energy * window * ref_power) < MIN_MATCH:
            return None
        return pos - lag

    events = []
    unmatched: list[int] = []

    def flush_unmatched() -> None:
        if len(unmatched) >= 2:
            events.append((unmatched[0], unmatched[-1] + window - unmatched[0], 'unmatched', 0))
        unmatched.clear()

    offset = None
    for pos in range(lo, hi - window, hop):
        segment = noise[pos:pos + window]
        energy = float(segment @ segment)
        if energy < 0.01 * window * ref_power:
            flush_unmatched()
            continue
        found = locate(pos, segment, energy, offset, narrow) if offset is not None else None
        if found is None:
            found = locate(pos, segment, energy, onset if offset is None else offset, wide)
        if found is None and unmatched and len(unmatched) % FULL_SEARCH_AFTER == 0 and full_searches < MAX_FULL_SEARCHES:
            full_searches += 1
            found = locate_anywhere(pos, segment, energy)
        if found is None:
            unmatched.append(pos)
            continue
        flush_unmatched()
        if offset is not None and abs(found - offset) >= MIN_STEP_SAMPLES:
            events.append((pos, 0, 'delay' if found > offset else 'skip', abs(found - offset)))
        offset = found
    flush_unmatched()
    return events


def find_glitches(left: np.ndarray, right: np.ndarray, timeline: np.ndarray, rate: int) -> tuple[float, float, list[Glitch]]:
    """
    Returns the tone's onset and end in seconds and the glitches between them.
    timeline is the album's noise at the recording rate.
    """
    level = np.abs(left)
    peak = float(level.max(initial=0.0))
    if peak < 0.05:
        raise RuntimeError('the recording is silent: the browser produced no audio')
    audible = np.flatnonzero(level > 0.1 * peak)
    onset, end = int(audible[0]), int(audible[-1])
    edge = int(EDGE_SEC * rate)
    lo, hi = onset + edge, end - edge
    body = left[lo:hi]
    amplitude = float(np.percentile(np.abs(body), 99.9))

    events: list[Event] = []
    quiet = np.abs(body) < 0.1 * amplitude
    edges = np.diff(np.concatenate(([0], quiet.astype(np.int8), [0])))
    for start, stop in zip(np.flatnonzero(edges == 1), np.flatnonzero(edges == -1)):
        if stop - start >= int(MIN_SILENCE_SEC * rate):
            events.append((lo + int(start), int(stop - start), 'silence', 0))

    max_step = 2 * np.pi * TONE_HZ * amplitude / rate
    for index in np.flatnonzero(np.abs(np.diff(body)) > JUMP_FACTOR * max_step):
        events.append((lo + int(index), 1, 'jump', 0))

    events += _offset_steps(right, timeline, lo, hi, onset, rate)
    glitches = [Glitch((s - onset) / rate, n / rate, '+'.join(k), step / rate) for s, n, k, step in _merge(events, rate)]
    return onset / rate, end / rate, glitches


def self_test() -> None:
    rate = 48_000
    rng = np.random.default_rng(2)
    n = rate * 3
    t = np.arange(n) / rate
    tone = TONE_AMPLITUDE * np.sin(2 * np.pi * TONE_HZ * t)
    noise = NOISE_AMPLITUDE * rng.uniform(-1, 1, n)
    assert not find_glitches(tone, noise, noise, rate)[2], 'clean signal reported a glitch'

    gap_l, gap_r = tone.copy(), noise.copy()
    gap_l[rate:rate + int(0.05 * rate)] = 0
    gap_r[rate:rate + int(0.05 * rate)] = 0
    found = find_glitches(gap_l, gap_r, noise, rate)[2]
    assert len(found) == 1 and abs(found[0].start - 1.0) < 0.002 and 'silence' in found[0].kind, found

    # 50 ms is 22 whole tone periods: only the timeline shows it.
    cut = int(0.05 * rate)
    skip_l = np.concatenate((tone[:2 * rate], tone[2 * rate + cut:]))
    skip_r = np.concatenate((noise[:2 * rate], noise[2 * rate + cut:]))
    found = find_glitches(skip_l, skip_r, noise, rate)[2]
    assert len(found) == 1 and abs(found[0].start - 2.0) < 0.02 and found[0].kind == 'skip', found
    assert abs(found[0].step - 0.05) < 0.001, found

    # A few samples cut at a tone peak: no visible jump, still a timeline step.
    peak = int(round((2.0 + 0.25 / TONE_HZ) * rate))
    few_l = np.concatenate((tone[:peak], tone[peak + 3:]))
    few_r = np.concatenate((noise[:peak], noise[peak + 3:]))
    found = find_glitches(few_l, few_r, noise, rate)[2]
    assert len(found) == 1 and 'skip' in found[0].kind and abs(found[0].step - 3 / rate) < 1e-9, found

    # Past the wide search: the whole timeline is searched again.
    long_l = np.concatenate((tone[:rate], tone[rate + int(0.8 * rate):]))
    long_r = np.concatenate((noise[:rate], noise[rate + int(0.8 * rate):]))
    found = find_glitches(long_l, long_r, noise, rate)[2]
    assert len(found) == 1 and abs(found[0].start - 1.0) < 0.02 and abs(found[0].step - 0.8) < 0.001, found
    print('self-test passed')


def make_album(directory: Path, tracks: int, track_seconds: float, control: str | None) -> Album:
    """
    Writes the tracks. control 'gap' silences the tone for CONTROL_SEC at the
    start of the second track; 'skip' cuts CONTROL_SEC of both channels there.
    """
    rng = np.random.default_rng(1)
    # Lengths off the FLAC block grid, like real tracks.
    lengths = [int(track_seconds * ALBUM_RATE) + 1237 * (i + 1) for i in range(tracks)]
    control_len = int(CONTROL_SEC * ALBUM_RATE)
    total = sum(lengths) + control_len
    t = np.arange(total) / ALBUM_RATE
    left = TONE_AMPLITUDE * np.sin(2 * np.pi * TONE_HZ * t)
    right = NOISE_AMPLITUDE * rng.uniform(-1, 1, total)
    if control == 'gap':
        left[lengths[0]:lengths[0] + control_len] = 0
    pcm = (np.stack((left, right), axis=1) * 32767).astype('<i2')

    album = []
    offset = 0
    for i, length in enumerate(lengths):
        if control == 'skip' and i == 1:
            offset += control_len
        name = f't{i + 1}'
        wav = directory / f'{name}.wav'
        with wave.open(str(wav), 'wb') as out:
            out.setnchannels(2)
            out.setsampwidth(2)
            out.setframerate(ALBUM_RATE)
            out.writeframes(pcm[offset:offset + length].tobytes())
        subprocess.run(['flac', '-s', '-f', '-o', str(directory / f'{name}.flac'), str(wav)], check=True)
        wav.unlink()
        album.append({'id': name, 'url': f'{directory.name}/{name}.flac', 'seconds': length / ALBUM_RATE})
        offset += length
    return Album(album, pcm[:, 1].astype(np.float64) / 32767)


def start_pulse(rate: int) -> None:
    subprocess.run(['pulseaudio', '--kill'], capture_output=True)
    for _ in range(50):
        if subprocess.run(['pulseaudio', '--check'], capture_output=True).returncode != 0:
            break
        time.sleep(0.1)
    config = Path(os.environ['HOME']) / '.config' / 'pulse'
    config.mkdir(parents=True, exist_ok=True)
    (config / 'daemon.conf').write_text(
        f'default-sample-rate = {rate}\nalternate-sample-rate = {rate}\nexit-idle-time = -1\n')
    Path(os.environ['XDG_RUNTIME_DIR']).mkdir(parents=True, exist_ok=True, mode=0o700)
    subprocess.run([
        'pulseaudio', '--daemonize=yes', '-n',
        f'--load=module-null-sink sink_name=out rate={rate} channels=2',
        '--load=module-native-protocol-unix',
    ], check=True)
    subprocess.run(['pactl', 'set-default-sink', 'out'], check=True)


def serve(root: Path) -> tuple[http.server.ThreadingHTTPServer, int]:
    class QuietHandler(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(QuietHandler, directory=str(root)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, server.server_address[1]


def play_and_record(case: Case, album: Album, port: int, raw: Path, stress: int, report: dict) -> None:
    from playwright.sync_api import sync_playwright

    settings = {'enableWebAudioGaplessDebug': 'true'}
    if case.direct:
        settings['enableWebAudioGaplessDirectOutput'] = 'true'
    album_seconds = sum(t['seconds'] for t in album.tracks)

    start_pulse(case.rate)
    burners = [subprocess.Popen([sys.executable, '-c', 'while True: pass']) for _ in range(stress)]
    with open(raw, 'wb') as sink:
        recorder = subprocess.Popen(
            ['parec', '-d', 'out.monitor', f'--rate={case.rate}', '--channels=2', '--format=float32le', '--raw'],
            stdout=sink)
        try:
            with sync_playwright() as p:
                browser = p.firefox.launch(headless=True, firefox_user_prefs={
                    'media.autoplay.default': 0,
                    'media.autoplay.blocking_policy': 0,
                    'media.cubeb.backend': 'pulse',
                })
                page = browser.new_page()
                page.on('pageerror', lambda err: report['console'].append(f'pageerror: {err}'))
                try:
                    page.goto(f'http://127.0.0.1:{port}/page.html')
                    page.evaluate('([tracks, settings]) => { window.startAlbum(tracks, settings); }',
                                  [album.tracks, settings])
                    page.wait_for_function('window.e2e.done', timeout=(album_seconds + 60) * 1000, polling=500)
                    # Let the output drain before the recorder stops.
                    time.sleep(0.5)
                finally:
                    try:
                        state = page.evaluate('window.e2e')
                        report['console'] += state['console']
                        report.update(log=state['log'], handoff=state['handoff'], error=state['error'])
                    except Exception as err:
                        report['console'].append(f'could not read the page state: {err}')
                    finally:
                        browser.close()
        finally:
            for process in [recorder, *burners]:
                process.terminate()
                process.wait()


def check(case: Case, album: Album, raw: Path) -> bool:
    album_seconds = sum(t['seconds'] for t in album.tracks)
    samples = np.fromfile(raw, dtype='<f4')
    recording = samples[:len(samples) // 2 * 2].reshape(-1, 2).astype(np.float64)
    timeline = album.timeline
    if case.rate != ALBUM_RATE:
        common = np.gcd(case.rate, ALBUM_RATE)
        timeline = resample_poly(timeline, case.rate // common, ALBUM_RATE // common)
    onset, end, glitches = find_glitches(recording[:, 0], recording[:, 1], timeline, case.rate)
    played = end - onset
    print(f'   played {played:.3f} s of {album_seconds:.3f} s')

    boundaries = np.cumsum([t['seconds'] for t in album.tracks])[:-1]
    located = []
    for glitch in glitches:
        nearest = int(np.argmin(np.abs(boundaries - glitch.start)))
        offset = glitch.start - boundaries[nearest]
        at_boundary = abs(offset) <= BOUNDARY_WINDOW_SEC
        located.append((glitch, nearest if at_boundary else None))
        where = f'at boundary {nearest + 1}->{nearest + 2} ({offset * 1000:+.0f} ms)' if at_boundary else 'mid-track'
        size = f'{glitch.duration * 1000:.1f} ms'
        if glitch.step:
            size = f'{glitch.step * 1000:.2f} ms of audio' + (f' ({size} silent)' if 'silence' in glitch.kind else '')
        print(f'   glitch {glitch.kind} at {glitch.start:8.3f} s, {size}, {where}')

    if case.control:
        expected = {'gap': 'silence', 'skip': 'skip'}[case.control]
        glitch = located[0][0] if located else None
        size = (glitch.step if case.control == 'skip' else glitch.duration) if glitch else 0.0
        ok = len(located) == 1 and located[0][1] == 0 and expected in glitch.kind and abs(size - CONTROL_SEC) < 0.005
        print(f'   {"PASS" if ok else "FAIL"}: expected exactly a {CONTROL_SEC * 1000:.0f} ms {expected} at boundary 1->2')
        return ok
    if abs(played - album_seconds) > LENGTH_TOLERANCE_SEC:
        print(f'   FAIL: played length is off by {(played - album_seconds) * 1000:+.1f} ms')
        return False
    print(f'   {"FAIL" if glitches else "PASS"}: {len(glitches)} glitch(es)')
    return not glitches


def run_case(name: str, case: Case, album: Album, port: int, out: Path, scratch: Path, stress: int) -> bool:
    route = 'direct output' if case.direct else 'media element output'
    control = f', control album with a known {case.control}' if case.control else ''
    print(f'== {name}: sink {case.rate} Hz, {route}{control}', flush=True)
    raw = scratch / f'{name}.f32'
    report = {'console': [], 'log': [], 'handoff': None, 'error': None}
    try:
        play_and_record(case, album, port, raw, stress, report)
        if report['error']:
            print(f'   FAIL: the page failed: {report["error"]}')
            return False
        if report['handoff']:
            print(f'   FAIL: handed off to the normal player: {report["handoff"]}')
            return False
        switched = any('switched AudioContext sample rate' in line for line in report['console'])
        if switched != (case.rate != ALBUM_RATE):
            print(f'   FAIL: AudioContext switched: {"yes" if switched else "no"}, expected the opposite')
            return False
        return check(case, album, raw)
    except Exception as err:
        print(f'   FAIL: {type(err).__name__}: {err}')
        return False
    finally:
        raw.unlink(missing_ok=True)
        (out / f'{name}.console.log').write_text('\n'.join(report['console']) + '\n')
        (out / f'{name}.events.json').write_text(json.dumps(report['log'], indent=2) + '\n')


def positive(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError('must be at least 1')
    return number


def case_list(value: str) -> list[str]:
    names = value.split(',')
    unknown = [n for n in names if n not in CASES]
    if unknown:
        raise argparse.ArgumentTypeError(f'unknown case(s) {", ".join(unknown)}; choose from {", ".join(CASES)}')
    return names


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--out', type=Path, default=Path('out'))
    parser.add_argument('--tracks', type=int, default=6, choices=range(2, 100), metavar='2..99')
    parser.add_argument('--track-seconds', type=float, default=20.0)
    parser.add_argument('--cases', type=case_list, default=list(CASES), help=f'comma-separated, from: {", ".join(CASES)}')
    parser.add_argument('--repeat', type=positive, default=1, help='runs per case')
    parser.add_argument('--stress', type=int, default=0, help='busy-loop processes during playback')
    parser.add_argument('--self-test', action='store_true', help='only check the glitch detector')
    args = parser.parse_args()

    self_test()
    if args.self_test:
        return 0

    args.out.mkdir(parents=True, exist_ok=True)
    root = Path(tempfile.mkdtemp())
    results = {}
    with contextlib.ExitStack() as stack:
        stack.callback(shutil.rmtree, root, ignore_errors=True)
        shutil.copy(E2E_DIR / 'page.html', root)
        shutil.copy(E2E_DIR / 'gaplessPlayer.js', root)
        albums = {}
        for control in {CASES[n].control for n in args.cases}:
            directory = root / (control or 'album')
            directory.mkdir()
            albums[control] = make_album(directory, args.tracks, args.track_seconds, control)
        server, port = serve(root)
        stack.callback(server.shutdown)
        for case_name in args.cases:
            case = CASES[case_name]
            for run in range(1, args.repeat + 1):
                name = case_name if args.repeat == 1 else f'{case_name}-{run}'
                results[name] = run_case(name, case, albums[case.control], port, args.out, root, args.stress)

    print('== summary')
    for name, ok in results.items():
        print(f'   {"PASS" if ok else "FAIL"} {name}')
    return 0 if all(results.values()) else 1


if __name__ == '__main__':
    sys.exit(main())
