import assert from 'node:assert/strict';
import test from 'node:test';
import { iconHitbox, makeContext, moveIcon, pageAfterSwipe, timeContext } from './model.mjs';

test('short and vertical swipes and swipes into end stops keep the current page', () => {
    assert.equal(pageAfterSwipe(0, 3, 400, 170, 0), 0);
    assert.equal(pageAfterSwipe(2, 3, 400, -170, 0), 2);
    assert.equal(pageAfterSwipe(1, 3, 400, 120, 140), 1);
    assert.equal(pageAfterSwipe(1, 3, 400, 30, 0), 1);
    assert.equal(pageAfterSwipe(1, 3, 400, 90, 0), 0);
    assert.equal(pageAfterSwipe(1, 3, 400, -90, 0), 2);
});

test('icon hitboxes use Android cell insets and fit the viewport', () => {
    const hitbox = iconHitbox([0.1, 0.2, 0.3, 0.4]);
    for (const [i, expected] of [0.136, 0.218, 0.264, 0.342].entries()) {
        assert.ok(Math.abs(hitbox[i] - expected) < 1e-9);
    }
});

test('dragging onto an occupied slot swaps icons, including between pages', () => {
    const pages = [{ 1: 'camera' }, { 4: 'music' }];
    assert.equal(moveIcon(pages, 0, 1, 1, 4), true);
    assert.deepEqual(pages, [{ 1: 'music' }, { 4: 'camera' }]);
    assert.equal(moveIcon(pages, 1, 4, 1, 3), true);
    assert.deepEqual(pages, [{ 1: 'music' }, { 3: 'camera' }]);
    assert.equal(moveIcon(pages, 1, 2, 0, 1), false);
});

test('context publishes only the settled page icons and android-shaped signals', () => {
    const pages = [{ 0: 'camera' }, { 5: 'music', 9: 'clock' }];
    const inputs = { hour: 12, playing: true, bpm: 128, accent: '#22aaff', weather: 'storm',
        intensity: 0.8, temperature: 24, wind: 6, alert: 'orange', layout: true };
    const context = makeContext(inputs, pages, 1, [393, 852]);
    assert.equal(context.simulated, true);
    assert.deepEqual(context.layout.pageIndex, 1);
    assert.equal(context.layout.rects.length, 2);
    assert.equal(context.media.beatBpm, 128);
    assert.equal(context.weather.code, 'storm');
    assert.equal(context.alert.active, true);
    assert.deepEqual(makeContext({ ...inputs, layout: false }, pages, 1, [393, 852]).layout.rects, []);
    const [left, top, right, bottom] = makeContext(inputs, pages, 1, [800, 360]).layout.rects[0];
    assert.ok(Math.abs((right - left) * 800 - (bottom - top) * 360) < 2);
    assert.equal(timeContext(6).phase, 'dawn');
    assert.equal(timeContext(12).dayFactor, 1);
    assert.equal(timeContext(23).dayFactor, 0);
});
