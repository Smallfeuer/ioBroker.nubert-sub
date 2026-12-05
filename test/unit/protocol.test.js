'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../lib/protocol');

test('power on/off with length byte', () => {
    assert.deepEqual(P.encode('power', true), [0x1f, 0x01, 0x00]);
    assert.deepEqual(P.encode('power', false), [0x1f, 0x01, 0x01]);
    assert.deepEqual(P.encode('power', 'true'), [0x1f, 0x01, 0x00]);
});

test('switching off wakes the sub first unless it was switched off by us', () => {
    assert.equal(P.needsWake(false, null), true);
    assert.equal(P.needsWake(false, 'on'), true);
    assert.equal(P.needsWake(false, 'off'), false);
    assert.equal(P.needsWake(true, null), false);
    assert.equal(P.needsWake(true, 'off'), false);
});

test('level in dB, clamped to -15..+6', () => {
    assert.deepEqual(P.encode('level', -9), [0x0b, 0x01, 6]);
    assert.deepEqual(P.encode('level', 0), [0x0b, 0x01, 15]);
    assert.deepEqual(P.encode('level', 20), [0x0b, 0x01, 21]);
    assert.deepEqual(P.encode('level', -40), [0x0b, 0x01, 0]);
});

test('lowpass in 5 Hz steps, clamped to 35..140', () => {
    assert.deepEqual(P.encode('lowpass', 35), [0x29, 0x01, 0]);
    assert.deepEqual(P.encode('lowpass', 80), [0x29, 0x01, 9]);
    assert.deepEqual(P.encode('lowpass', 140), [0x29, 0x01, 21]);
    assert.deepEqual(P.encode('lowpass', 500), [0x29, 0x01, 21]);
});

test('phase and raw', () => {
    assert.deepEqual(P.encode('phase180', true), [0xa5, 0x01, 0x01]);
    assert.deepEqual(P.encode('phase180', false), [0xa5, 0x01, 0x00]);
    assert.deepEqual(P.encode('raw', '1f 01 00'), [0x1f, 0x01, 0x00]);
    assert.throws(() => P.encode('raw', 'zz'));
    assert.throws(() => P.encode('roomEq', true));
    assert.throws(() => P.encode('level', 'abc'));
});

test('parse status replies', () => {
    assert.deepEqual(P.parse([0x1e, 0x01, 0x00]).states, { power: true });
    assert.deepEqual(P.parse([0x1e, 0x01, 0x01]).states, { power: false });
    assert.deepEqual(P.parse([0x0a, 0x01, 0x06]).states, { level: -9 });
    assert.deepEqual(P.parse([0x28, 0x01, 0x09]).states, { lowpass: 80 });
    assert.deepEqual(P.parse([0xa4, 0x01, 0x01]).states, { phase180: true });
    assert.deepEqual(P.parse([0xe4, 0x01, 0x00]).states, { roomEq: false });
    assert.deepEqual(P.parse([0x82, 0x04, 0x00, 0x02, 0x00, 0x07]).states, {});
    assert.deepEqual(P.parse([0x1e]).states, {});
});

test('input, auto power and LED', () => {
    assert.deepEqual(P.encode('input', 0), [0x0f, 0x01, 0x00]);
    assert.deepEqual(P.encode('input', 'wireless'), [0x0f, 0x01, 0x01]);
    assert.deepEqual(P.encode('input', 'AUX'), [0x0f, 0x01, 0x00]);
    assert.throws(() => P.encode('input', 2));
    assert.deepEqual(P.encode('autoPower', true), [0x1b, 0x01, 0x01]);
    assert.deepEqual(P.encode('autoPower', false), [0x1b, 0x01, 0x00]);
    assert.deepEqual(P.encode('led', 0), [0x45, 0x01, 0x00]);
    assert.deepEqual(P.encode('led', 'auto dim'), [0x45, 0x01, 0x01]);
    assert.deepEqual(P.encode('led', 'autoOff'), [0x45, 0x01, 0x02]);
    assert.throws(() => P.encode('led', 3));
    assert.throws(() => P.encode('led', 'blink'));
    assert.deepEqual(P.parse([0x0e, 0x01, 0x01]).states, { input: 1 });
    assert.deepEqual(P.parse([0x0e, 0x01, 0x07]).states, {});
    assert.deepEqual(P.parse([0x1a, 0x01, 0x01]).states, { autoPower: true });
    assert.deepEqual(P.parse([0x44, 0x01, 0x02]).states, { led: 2 });
});

test('status request asks for all values', () => {
    assert.equal(P.STATUS_REQ[1], P.STATUS_REQ.length - 2);
});

test('parse firmware', () => {
    const r = P.parse([0x02, 0x05, 0x01, ...Buffer.from('1.23')]);
    assert.deepEqual(r.firmware, { index: 1, text: '1.23' });
});

test('hex formatting', () => {
    assert.equal(P.hex([0x1f, 0x01, 0x00]), '1f 01 00');
});

test('recognise Nubert device names', () => {
    assert.equal(P.isNubert('nubert X-Sub'), true);
    assert.equal(P.isNubert('nuPro X-4000'), true);
    assert.equal(P.isNubert('S24+ von Maicel'), false);
    assert.equal(P.isNubert(undefined), false);
});
