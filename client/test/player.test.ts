import { strict as assert } from 'node:assert';
import { afterEach, test } from 'node:test';
import { ENDED_DELAY_SEC, START_LEAD_SEC, createHarness, disposeAll, flush, holdDecode, holdFetch, track } from './fakes';

const TICKS_PER_MS = 10_000;

afterEach(disposeAll);

async function playAlbum(h: ReturnType<typeof createHarness>, items: ReturnType<typeof track>[], startIndex = 0): Promise<void> {
    void h.player.play({ items, startIndex });
    await flush();
}

function itemId(h: ReturnType<typeof createHarness>, id: string): string {
    return h.player.getPlaylistSync().find(i => i.Id === id)?.PlaylistItemId as string;
}

test('gapless boundary schedules the next track at the exact end and pairs reports', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    const [a] = h.ctx().live('A');
    const [b] = h.ctx().live('B');
    assert.ok(b, 'B is scheduled before A ends');
    assert.equal(b.startedAt, a.endsAt);

    await h.ctx().advance(121);
    assert.deepEqual(h.ctx().audible(), ['B']);
    await h.ctx().advance(90);

    assert.deepEqual(h.log(), ['start A', 'stop A@120000>B', 'start B', 'stop B@90000>-']);
});

test('next reports the interrupted position and starts the next item once', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(30 + START_LEAD_SEC);

    void h.player.nextTrack();
    await flush();

    assert.deepEqual(h.log(), ['start A', 'stop A@30000>B', 'start B']);
    assert.deepEqual(h.ctx().audible(), ['B']);
});

test('previous within 3 s goes to the previous item', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)], 1);
    await h.ctx().advance(1 + START_LEAD_SEC);

    void h.player.previousTrack();
    await flush();

    assert.deepEqual(h.log(), ['start B', 'stop B@1000>A', 'start A']);
    assert.deepEqual(h.ctx().audible(), ['A']);
});

test('stop(true) reports the playing item once and ends the session', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);

    await h.player.stop(true);
    await flush();
    assert.equal(h.ctx().state, 'closed');

    assert.deepEqual(h.log(), ['start A', 'stop A@10000>-']);
    assert.equal(h.destroyed(), true);
});

test('album switch reports the replaced item before the stream state is cleared', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(42 + START_LEAD_SEC);

    await h.switchTo([track('C', 100), track('D', 100)]);

    assert.equal(h.destroyed(), false);
    assert.deepEqual(h.log(), ['start A', 'stop A@42000>A', 'start C']);
    assert.deepEqual(h.ctx().audible(), ['C']);
});

test('pause during the initial load stays silent until unpause', async () => {
    const h = createHarness();
    const release = holdFetch('A');
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    assert.equal(h.player.paused(), false);

    h.player.pause();
    assert.equal(h.player.paused(), true);
    release();
    await flush();
    assert.deepEqual(h.ctx().audible(), []);

    void h.player.unpause();
    await flush();
    assert.deepEqual(h.ctx().audible(), ['A']);
    assert.deepEqual(h.log(), ['start A']);
});

test('pause while next is still downloading stays silent until unpause', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);
    await h.ctx().advance(20 + START_LEAD_SEC);
    const release = holdFetch('C');

    void h.player.setCurrentPlaylistItem(itemId(h, 'C'));
    await flush();
    h.player.pause();
    release();
    await flush();
    await h.ctx().advance(5);
    assert.deepEqual(h.ctx().audible(), []);
    assert.equal(h.player.currentTime(), 0);

    void h.player.unpause();
    await flush();
    assert.deepEqual(h.ctx().audible(), ['C']);
    assert.deepEqual(h.log(), ['start A', 'stop A@20000>C', 'start C']);
});

test('seek during the initial load starts at the seek target', async () => {
    const h = createHarness();
    const release = holdFetch('A');
    await playAlbum(h, [track('A', 120), track('B', 90)]);

    void h.player.seek(30_000 * TICKS_PER_MS);
    release();
    await flush();
    await h.ctx().advance(1 + START_LEAD_SEC);

    assert.equal(Math.round(h.player.currentTime()), 31_000);
    assert.equal(h.ctx().live('A')[0].offset, 30);
    assert.deepEqual(h.log(), ['start A']);
});

test('undecodable first track hands off once and the player switch stays silent', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120, { undecodable: true }), track('B', 90)]);

    assert.equal(h.handoffs.length, 1);
    assert.deepEqual(h.handoffs[0].items.map(i => [i.Id, i.GaplessFallback]), [['A', true], ['B', true]]);
    assert.equal(h.destroyed(), true);
    assert.deepEqual(h.log(), ['start A', 'stop A@0>A']);
});

test('pause during an undecodable load hands off only on unpause', async () => {
    const h = createHarness();
    const release = holdFetch('A');
    await playAlbum(h, [track('A', 120, { undecodable: true }), track('B', 90)]);
    h.player.pause();
    release();
    await flush();
    assert.equal(h.handoffs.length, 0);

    void h.player.unpause();
    await flush();

    assert.equal(h.handoffs.length, 1);
    assert.deepEqual(h.log(), ['start A', 'stop A@0>A']);
});

test('next onto an undecodable track reports the old item and hands off once', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90, { undecodable: true }), track('C', 90)]);
    await h.ctx().advance(20 + START_LEAD_SEC);

    void h.player.nextTrack();
    await flush();

    assert.equal(h.handoffs.length, 1);
    assert.deepEqual(h.handoffs[0].items.map(i => i.Id), ['B', 'C']);
    assert.equal(h.destroyed(), true);
    assert.deepEqual(h.log(), ['start A', 'stop A@20000>B']);
});

test('stop while the initial decode is still running ignores its late result', async () => {
    const h = createHarness();
    const release = holdDecode('A');
    await playAlbum(h, [track('A', 120), track('B', 90)]);

    await h.player.stop(true);
    release();
    await flush();

    assert.deepEqual(h.ctx().sources.filter(s => s.playing), []);
    assert.equal(h.handoffs.length, 0);
    assert.deepEqual(h.log(), ['start A', 'stop A@0>-']);
});

test('removing the loading item starts its successor and ignores the late decode', async () => {
    const h = createHarness();
    const release = holdDecode('A');
    await playAlbum(h, [track('A', 120), track('B', 90)]);

    await h.player.removeFromPlaylist(itemId(h, 'A'));
    await flush();
    release();
    await flush();

    assert.deepEqual(h.log(), ['start A', 'stop A@0>B', 'start B']);
    assert.deepEqual(h.ctx().sources.filter(s => s.playing).map(s => s.buffer?.id), ['B']);
    assert.equal(h.handoffs.length, 0);
});

test('position does not count the download time of a start', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);
    const release = holdFetch('C');

    void h.player.setCurrentPlaylistItem(itemId(h, 'C'));
    await flush();
    await h.ctx().advance(3);
    assert.equal(Math.round(h.player.currentTime()), 0);

    release();
    await flush();
    await h.ctx().advance(1 + START_LEAD_SEC);
    assert.equal(Math.round(h.player.currentTime()), 1000);
});

test('removing the current last track reports its real position', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 120)], 1);
    await h.ctx().advance(60 + START_LEAD_SEC);

    await h.player.removeFromPlaylist(itemId(h, 'B'));
    await flush();

    assert.deepEqual(h.log(), ['start B', 'stop B@60000>A', 'start A']);
});

test('missed boundary recovers in place with a frozen position', async () => {
    const h = createHarness();
    const release = holdFetch('B');
    await playAlbum(h, [track('A', 120), track('B', 90)]);

    await h.ctx().advance(125);
    assert.deepEqual(h.log(), ['start A', 'stop A@120000>B']);
    assert.equal(h.player.currentTime(), 0);

    release();
    await flush();
    assert.deepEqual(h.log(), ['start A', 'stop A@120000>B', 'start B']);
    assert.deepEqual(h.ctx().audible(), ['B']);
});

test('stop during boundary recovery cancels the awaited item at 0', async () => {
    const h = createHarness();
    holdFetch('B');
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(125);

    await h.player.stop(true);

    assert.deepEqual(h.log(), ['start A', 'stop A@120000>B', 'stop B@0>-']);
});

test('RepeatOne restarts the track at its end', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 60), track('B', 90)]);
    h.player.setRepeatMode('RepeatOne');

    await h.ctx().advance(61);

    assert.deepEqual(h.log(), ['start A', 'stop A@60000>A', 'start A']);
    assert.deepEqual(h.ctx().audible(), ['A']);
});

test('RepeatAll wraps from the last track to the first', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 60), track('B', 60)], 1);
    h.player.setRepeatMode('RepeatAll');
    await flush();

    await h.ctx().advance(61);

    assert.deepEqual(h.log(), ['start B', 'stop B@60000>A', 'start A']);
    assert.deepEqual(h.ctx().audible(), ['A']);
});

test('queue edit during the initial load still starts the item once', async () => {
    const h = createHarness();
    const release = holdFetch('A');
    await playAlbum(h, [track('A', 120), track('B', 90)]);

    h.player.queueNext([track('X', 60)]);
    release();
    await flush();

    assert.deepEqual(h.log(), ['start A']);
    assert.deepEqual(h.ctx().audible(), ['A']);
    assert.equal(h.handoffs.length, 0);
});

test('stop after a seek reports the position rounded to whole milliseconds', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(5 + START_LEAD_SEC);

    void h.player.seek(50_000 * TICKS_PER_MS);
    await flush();
    await h.ctx().advance(2.0004 + START_LEAD_SEC);
    await h.player.stop(true);

    assert.deepEqual(h.log(), ['start A', 'stop A@52000>-']);
});

test('pause while a seek waits for a suspended context keeps the seek target', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased();
    void h.player.seek(50_000 * TICKS_PER_MS);
    h.player.pause();
    release();
    await flush();
    assert.deepEqual(h.ctx().audible(), []);
    assert.equal(h.player.currentTime(), 50_000);

    void h.player.unpause();
    await flush();
    await h.ctx().advance(1 + START_LEAD_SEC);
    assert.equal(Math.round(h.player.currentTime()), 51_000);
    assert.deepEqual(h.log(), ['start A']);
});

test('pause while an unpause waits for a suspended context stays paused', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);
    h.player.pause();

    const release = h.ctx().suspendUntilReleased();
    void h.player.unpause();
    h.player.pause();
    release();
    await flush();

    assert.deepEqual(h.ctx().audible(), []);
    assert.equal(h.player.paused(), true);
    assert.equal(h.player.currentTime(), 10_000);
});

test('seek while an unpause waits for a suspended context starts at the seek target', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);
    h.player.pause();

    const release = h.ctx().suspendUntilReleased();
    void h.player.unpause();
    void h.player.seek(40_000 * TICKS_PER_MS);
    release();
    await flush();

    assert.deepEqual(h.ctx().audible(), ['A']);
    assert.deepEqual(h.ctx().live('A').map(s => s.offset), [40]);
    assert.deepEqual(h.log(), ['start A']);
});

test('pause while next waits for a suspended context pauses on the next item', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    h.player.pause();
    release();
    await flush();
    assert.deepEqual(h.ctx().audible(), []);
    assert.equal(h.player.currentTime(), 0);

    void h.player.unpause();
    await flush();
    assert.deepEqual(h.ctx().audible(), ['B']);
    assert.deepEqual(h.log(), ['start A', 'stop A@10000>B', 'start B']);
});

test('next whose target is removed during a suspended context keeps playback gapless', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 60), track('B', 90), track('C', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    await h.player.removeFromPlaylist(itemId(h, 'B'));
    release();
    await flush();
    assert.deepEqual(h.ctx().audible(), ['A']);
    const [a] = h.ctx().live('A');
    const [c] = h.ctx().live('C');
    assert.ok(c, 'C is scheduled before A ends');
    assert.equal(c.startedAt, a.endsAt);

    await h.ctx().advance(51);
    assert.deepEqual(h.ctx().audible(), ['C']);
    assert.deepEqual(h.log(), ['start A', 'stop A@60000>C', 'start C']);
});

test('unpause, seek and unpause again during one wait start at the seek target', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);
    h.player.pause();

    const release = h.ctx().suspendUntilReleased();
    void h.player.unpause();
    void h.player.seek(30_000 * TICKS_PER_MS);
    assert.equal(h.player.currentTime(), 30_000);
    void h.player.unpause();
    release();
    await flush();

    assert.deepEqual(h.ctx().live('A').map(s => s.offset), [30]);
    assert.deepEqual(h.log(), ['start A']);
});

test('seek and queue edit while the initial start waits keep the seek target', async () => {
    const h = createHarness();
    const releaseDecode = holdDecode('A');
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    const release = h.ctx().suspendUntilReleased();
    releaseDecode();
    await flush();

    void h.player.seek(50_000 * TICKS_PER_MS);
    h.player.queueNext([track('X', 60)]);
    release();
    await flush();

    assert.deepEqual(h.ctx().live('A').map(s => s.offset), [50]);
    assert.deepEqual(h.log(), ['start A']);
});

test('next then unpause while paused and suspended plays the next item', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);
    h.player.pause();

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    void h.player.unpause();
    release();
    await flush();

    assert.deepEqual(h.ctx().audible(), ['B']);
    assert.deepEqual(h.log(), ['start A', 'stop A@10000>B', 'start B']);
});

test('stop while next waits for a suspended context reports the playing item once', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    await h.player.stop(true);
    release();
    await flush();

    assert.deepEqual(h.ctx().sources.filter(s => s.playing), []);
    assert.deepEqual(h.log(), ['start A', 'stop A@10000>-']);
});

test('an interrupted context (iOS) is resumed like a suspended one', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased('interrupted');
    void h.player.seek(50_000 * TICKS_PER_MS);
    h.player.pause();
    release();
    await flush();

    assert.deepEqual(h.ctx().audible(), []);
    assert.equal(h.player.currentTime(), 50_000);
});

test('pause right after next pauses on the next item', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);

    void h.player.nextTrack();
    h.player.pause();
    await flush();
    assert.deepEqual(h.ctx().audible(), []);
    assert.equal(h.player.currentTime(), 0);

    void h.player.unpause();
    await flush();
    assert.deepEqual(h.log(), ['start A', 'stop A@10000>B', 'start B']);
});

test('seek on a waiting next keeps the replaced item stop position', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(60 + START_LEAD_SEC);
    h.player.pause();

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    void h.player.seek(10_000 * TICKS_PER_MS);
    release();
    await flush();

    assert.deepEqual(h.ctx().live('B').map(s => s.offset), [10]);
    assert.deepEqual(h.log(), ['start A', 'stop A@60000>B', 'start B']);
});

test('stop before a seeked waiting next resumes reports the replaced item position', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(60 + START_LEAD_SEC);
    h.player.pause();

    h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    void h.player.seek(10_000 * TICKS_PER_MS);
    await h.player.stop(true);

    assert.deepEqual(h.log(), ['start A', 'stop A@60000>-']);
});

test('next twice while the context is suspended advances twice', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    void h.player.nextTrack();
    release();
    await flush();

    assert.deepEqual(h.ctx().audible(), ['C']);
    assert.deepEqual(h.log(), ['start A', 'stop A@10000>C', 'start C']);
});

test('a seek on a waiting next whose target is removed leaves the current item as it was', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);
    await h.ctx().advance(60 + START_LEAD_SEC);
    h.player.pause();

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    void h.player.seek(10_000 * TICKS_PER_MS);
    await h.player.removeFromPlaylist(itemId(h, 'B'));
    release();
    await flush();
    assert.equal(h.player.currentTime(), 60_000);

    void h.player.seek(30_000 * TICKS_PER_MS);
    await h.player.stop(true);
    assert.deepEqual(h.log(), ['start A', 'stop A@30000>-']);
});

test('next, next, previous during one wait lands on the second item', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    void h.player.nextTrack();
    void h.player.previousTrack();
    release();
    await flush();

    assert.deepEqual(h.ctx().audible(), ['B']);
    assert.deepEqual(h.log(), ['start A', 'stop A@10000>B', 'start B']);
});

test('previous after a waiting seek past 3 s restarts the item', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)], 1);
    await h.ctx().advance(1 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased();
    void h.player.seek(40_000 * TICKS_PER_MS);
    void h.player.previousTrack();
    release();
    await flush();

    assert.deepEqual(h.ctx().live('B').map(s => s.offset), [0]);
    assert.deepEqual(h.log(), ['start B']);
});

test('queue edit during a decode wait keeps a waiting seek on the target', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);
    const releaseDecode = holdDecode('C');
    void h.player.nextTrack();
    void h.player.nextTrack();
    await flush();

    const release = h.ctx().suspendUntilReleased();
    void h.player.seek(30_000 * TICKS_PER_MS);
    h.player.queueNext([track('X', 60)]);
    release();
    releaseDecode();
    await flush();

    assert.deepEqual(h.ctx().live('C').map(s => s.offset), [30]);
    assert.deepEqual(h.log(), ['start A', 'stop A@10000>C', 'start C']);
});

test('unpause after a waiting target is removed resumes where the item was', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);
    await h.ctx().advance(60 + START_LEAD_SEC);
    h.player.pause();

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    void h.player.seek(10_000 * TICKS_PER_MS);
    await h.player.removeFromPlaylist(itemId(h, 'B'));
    void h.player.unpause();
    release();
    await flush();

    assert.deepEqual(h.ctx().live('A').map(s => s.offset), [60]);
    assert.deepEqual(h.log(), ['start A']);
});

test('pause while a select waits for a suspended context pauses on the selected item', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased();
    void h.player.setCurrentPlaylistItem(itemId(h, 'C'));
    h.player.pause();
    release();
    await flush();
    assert.deepEqual(h.ctx().audible(), []);

    void h.player.unpause();
    await flush();
    assert.deepEqual(h.ctx().audible(), ['C']);
    assert.deepEqual(h.log(), ['start A', 'stop A@10000>C', 'start C']);
});

test('pause while a remove-current restart waits pauses on the successor', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased();
    void h.player.removeFromPlaylist(itemId(h, 'A'));
    h.player.pause();
    release();
    await flush();
    assert.deepEqual(h.ctx().audible(), []);

    void h.player.unpause();
    await flush();
    assert.deepEqual(h.ctx().audible(), ['B']);
    assert.deepEqual(h.log(), ['start A', 'stop A@10000>B', 'start B']);
});

test('removing a waiting target does not roll back a playing restart of the current item', async () => {
    const h = createHarness();
    const releaseB = holdFetch('B');
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);
    void h.player.nextTrack();
    await flush();
    h.player.queueNext([track('X', 60)]);
    const releaseA = holdFetch('A');
    void h.player.previousTrack();
    await flush();

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    await h.player.removeFromPlaylist(itemId(h, 'B'));
    release();
    releaseA();
    releaseB();
    await flush();

    assert.deepEqual(h.ctx().live('A').map(s => s.offset), [0]);
});

test('queue edit during the load keeps a waiting skip', async () => {
    const h = createHarness();
    const releaseA = holdFetch('A');
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    h.player.queueNext([track('Y', 60)]);
    release();
    releaseA();
    await flush();

    assert.deepEqual(h.ctx().audible(), ['B']);
    assert.deepEqual(h.log(), ['start A', 'stop A@0>B', 'start B']);
});

test('two queue edits during the load keep a waiting skip', async () => {
    const h = createHarness();
    const releaseA = holdFetch('A');
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    h.player.queueNext([track('Y', 60)]);
    h.player.queueNext([track('Z', 60)]);
    release();
    releaseA();
    await flush();

    assert.deepEqual(h.ctx().audible(), ['B']);
    assert.deepEqual(h.log(), ['start A', 'stop A@0>B', 'start B']);
});

test('seek after a queue edit during the load moves the waiting skip', async () => {
    const h = createHarness();
    const releaseA = holdFetch('A');
    const releaseB = holdFetch('B');
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    h.player.queueNext([track('Y', 60)]);
    void h.player.seek(30_000 * TICKS_PER_MS);
    release();
    releaseA();
    releaseB();
    await flush();

    assert.deepEqual(h.ctx().live('B').map(s => s.offset), [30]);
    assert.deepEqual(h.log(), ['start A', 'stop A@0>B', 'start B']);
});

test('two queue edits during a decode wait keep a waiting seek', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);
    const releaseDecode = holdDecode('C');
    void h.player.nextTrack();
    void h.player.nextTrack();
    await flush();

    const release = h.ctx().suspendUntilReleased();
    void h.player.seek(30_000 * TICKS_PER_MS);
    h.player.queueNext([track('X', 60)]);
    h.player.queueNext([track('W', 60)]);
    release();
    releaseDecode();
    await flush();

    assert.deepEqual(h.ctx().live('C').map(s => s.offset), [30]);
});

test('pause after a queue edit during the load keeps the waiting skip', async () => {
    const h = createHarness();
    const releaseA = holdFetch('A');
    const releaseB = holdFetch('B');
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    h.player.queueNext([track('Y', 60)]);
    h.player.pause();
    release();
    releaseA();
    releaseB();
    await flush();
    assert.deepEqual(h.ctx().audible(), []);

    void h.player.unpause();
    await flush();
    assert.deepEqual(h.ctx().audible(), ['B']);
});

test('removing the current item keeps a waiting skip', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    void h.player.nextTrack();
    await h.player.removeFromPlaylist(itemId(h, 'A'));
    release();
    await flush();

    assert.deepEqual(h.ctx().audible(), ['C']);
    assert.deepEqual(h.log(), ['start A', 'stop A@10000>C', 'start C']);
});

test('an undecodable target of a restarted waiting skip hands off once', async () => {
    const h = createHarness();
    const releaseA = holdFetch('A');
    await playAlbum(h, [track('A', 120), track('B', 90, { undecodable: true }), track('C', 90)]);

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    h.player.queueNext([track('Y', 60)]);
    release();
    releaseA();
    await flush();

    assert.equal(h.handoffs.length, 1);
    assert.deepEqual(h.handoffs[0].items.map(i => i.Id), ['B', 'Y', 'C']);
    assert.deepEqual(h.log(), ['start A', 'stop A@0>B']);
});

test('play next during a waiting skip queues after the skip target', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 60), track('C', 90)]);
    await h.ctx().advance(10 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    h.player.queueNext([track('Y', 60)]);
    release();
    await flush();
    assert.deepEqual(h.player.getPlaylistSync().map(i => i.Id), ['A', 'B', 'Y', 'C']);

    await h.ctx().advance(61);
    assert.deepEqual(h.ctx().audible(), ['Y']);
    assert.deepEqual(h.log(), ['start A', 'stop A@10000>B', 'start B', 'stop B@60000>Y', 'start Y']);
});

test('play next during a waiting previous queues after the earlier target', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)], 1);
    await h.ctx().advance(1 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased();
    void h.player.previousTrack();
    h.player.queueNext([track('Y', 60)]);
    assert.equal(h.player.currentItem()?.Id, 'B');
    release();
    await flush();
    assert.deepEqual(h.player.getPlaylistSync().map(i => i.Id), ['A', 'Y', 'B', 'C']);

    await h.ctx().advance(121);
    assert.deepEqual(h.ctx().audible(), ['Y']);
    assert.deepEqual(h.log(), ['start B', 'stop B@1000>A', 'start A', 'stop A@120000>Y', 'start Y']);
});

test('play next during a waiting RepeatAll wrap shifts the playing item by all inserts', async () => {
    const h = createHarness();
    await playAlbum(h, [track('A', 120), track('B', 90), track('C', 90)], 2);
    h.player.setRepeatMode('RepeatAll');
    await h.ctx().advance(10 + START_LEAD_SEC);

    const release = h.ctx().suspendUntilReleased();
    void h.player.nextTrack();
    h.player.queueNext([track('Y', 60), track('Z', 60)]);
    assert.equal(h.player.currentItem()?.Id, 'C');
    assert.equal(Math.round(h.player.currentTime()), 10_000);
    release();
    await flush();
    assert.deepEqual(h.player.getPlaylistSync().map(i => i.Id), ['A', 'Y', 'Z', 'B', 'C']);

    await h.ctx().advance(121);
    assert.deepEqual(h.ctx().audible(), ['Y']);
    assert.deepEqual(h.log(), ['start C', 'stop C@10000>A', 'start A', 'stop A@120000>Y', 'start Y']);
});

test('with debug logging the player logs the installed plugin version and the bundle build', (t) => {
    const debug = t.mock.method(console, 'debug', () => {});
    createHarness({ scriptData: { debugLogging: 'true', version: '1.2.3.4' } });

    const loaded = debug.mock.calls.find(c => c.arguments[0] === '[GaplessPlayer] loaded');
    assert.deepEqual(loaded?.arguments[1], { plugin: '1.2.3.4', bundle: 'test' });
});

test('without debug logging the player logs nothing on load', (t) => {
    const debug = t.mock.method(console, 'debug', () => {});
    createHarness({ scriptData: { version: '1.2.3.4' } });

    assert.equal(debug.mock.calls.length, 0);
});

test('a next item decoded after its start time starts late and logs by how much', async (t) => {
    const h = createHarness({ settings: { enableWebAudioGaplessDebug: 'true' } });
    const release = holdFetch('B');
    await playAlbum(h, [track('A', 120), track('B', 90)]);
    // Past A's end, before its ended event: B's start time has passed.
    await h.ctx().advance(START_LEAD_SEC + 120 + ENDED_DELAY_SEC / 2);
    release();
    await flush();
    const debug = t.mock.method(console, 'debug', () => {});

    await h.ctx().advance(ENDED_DELAY_SEC);

    assert.deepEqual(h.log(), ['start A', 'stop A@120000>B', 'start B']);
    assert.deepEqual(h.ctx().audible(), ['B']);
    const late = debug.mock.calls.find(c => c.arguments[0] === '[GaplessPlayer] next item was decoded too late to schedule; starting it late');
    assert.ok(late, 'the late start is logged');
    const { index, lateBySec } = late.arguments[1] as { index: number; lateBySec: number };
    assert.equal(index, 1);
    assert.ok(Math.abs(lateBySec - ENDED_DELAY_SEC) < 1 / 48_000, `late by ${lateBySec}s`);
});
