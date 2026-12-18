import { strict as assert } from 'node:assert';
import { afterEach, test } from 'node:test';
import { initToggleUi } from '../src/toggle';
import { addToggleButton, createHarness, disposeAll, flush, track } from './fakes';

afterEach(disposeAll);

const album = () => [track('A', 120), track('B', 90)];

// Jellyfin Media Player 1.12 (native/nativeshell.js): its audio transcoding
// profile has no Context, so stock getStreamUrls cannot build a URL.
const jmpProfile = {
    TranscodingProfiles: [{ Type: 'Audio' }, { Container: 'ts', Type: 'Video', Protocol: 'hls' }],
    DirectPlayProfiles: [{ Type: 'Audio' }, { Type: 'Photo' }, { Type: 'Video' }],
    CodecProfiles: []
};

const browserProfile = {
    TranscodingProfiles: [{ Container: 'mp3', Type: 'Audio', AudioCodec: 'mp3', Context: 'Streaming', Protocol: 'http' }],
    DirectPlayProfiles: [{ Container: 'flac', Type: 'Audio' }],
    CodecProfiles: []
};

/** Shows a now-playing bar and runs the toggle injection; returns what it injected. */
function mountNowPlayingBar(): unknown[] {
    const injected: unknown[] = [];
    const doc = globalThis.document as unknown as Record<string, unknown>;
    const queryAll = doc.querySelectorAll as (selector: string) => unknown[];
    const bar = {
        querySelector: (selector: string) => (selector === '.gaplessToggleButton' ? injected[0] ?? null : null),
        appendChild: (node: unknown) => injected.push(node)
    };
    doc.querySelectorAll = (selector: string) => (selector === '.nowPlayingBarRight' ? [bar] : queryAll(selector));
    doc.createElement = () => ({ style: {}, setAttribute(): void {}, addEventListener(): void {}, querySelector: () => null });
    (globalThis as Record<string, unknown>).MutationObserver = class { observe(): void {} };
    initToggleUi();
    return injected;
}

test('a host profile without an audio streaming transcoding profile is left to the host player', async () => {
    const h = createHarness({ appHost: { getDeviceProfile: async () => jmpProfile } });
    const button = addToggleButton();
    assert.equal(h.player.canPlayItem(null, { items: album() }), true);

    await flush();

    assert.equal(h.player.canPlayItem(null, { items: album() }), false);
    assert.equal(button.removed, true, 'the toggle would do nothing on this host');
    assert.deepEqual(mountNowPlayingBar(), [], 'a new now-playing bar gets no toggle');
});

test('a browser profile keeps the gapless player and its toggle', async () => {
    const h = createHarness({ appHost: { getDeviceProfile: async () => browserProfile } });
    const button = addToggleButton();
    await flush();

    assert.equal(h.player.canPlayItem(null, { items: album() }), true);
    assert.equal(button.removed, false);
    assert.equal(mountNowPlayingBar().length, 1);
});

test('a failing profile check keeps the gapless player', async () => {
    const h = createHarness({ appHost: { getDeviceProfile: () => Promise.reject(new Error('no profile')) } });
    const button = addToggleButton();
    await flush();

    assert.equal(h.player.canPlayItem(null, { items: album() }), true);
    assert.equal(button.removed, false);
});
