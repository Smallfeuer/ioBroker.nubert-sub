'use strict';

/**
 * Nubert X-Sub BLE protocol (X1 family).
 *
 * All commands are written "without response" to one GATT characteristic,
 * replies arrive as notifications on the same characteristic: <cmd> 01 <value>.
 */

const CHARACTERISTIC = 'dc968ed5-ed46-43d9-8562-ae5984e55e40';

const PASSWORD_REQ = [0x82, 0x00]; // handshake step 1 (the sub stays silent without it)
const INDICATION_ON = [0x4d, 0x01, 0x01]; // handshake step 2
const FIRMWARE_REQ = [0x02, 0x00];
// power, level, input, low-pass, phase, (0x34 unknown), room EQ, auto power, LED
const STATUS_REQ = [0x40, 0x09, 0x1e, 0x0a, 0x0e, 0x28, 0xa4, 0x34, 0xe4, 0x1a, 0x44];

/** Input values (command 0x0f, reply 0x0e). */
const INPUTS = { 0: 'AUX', 1: 'Wireless' };
/** LED modes (command 0x45, reply 0x44). */
const LED_MODES = { 0: 'normal', 1: 'auto dim', 2: 'auto off' };

const LEVEL_MIN = -15;
const LEVEL_MAX = 6;
const LOWPASS_MIN = 35;
const LOWPASS_MAX = 140;

function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
}

function toBool(v) {
    if (typeof v === 'string') {
        return ['true', '1', 'on'].includes(v.trim().toLowerCase());
    }
    return !!v;
}

/**
 * Accept the number or the (case-insensitive) name of an enum value.
 *
 * @param {unknown} v value
 * @param {Record<number, string>} map allowed values
 * @returns {number} the number
 */
function toEnum(v, map) {
    const text = String(v)
        .trim()
        .toLowerCase()
        .replace(/[\s_-]/g, '');
    for (const [k, name] of Object.entries(map)) {
        if (text === k || text === name.toLowerCase().replace(/[\s_-]/g, '')) {
            return Number(k);
        }
    }
    const allowed = Object.entries(map)
        .map(([k, n]) => `${k} (${n})`)
        .join(', ');
    throw new Error(`invalid value ${v}, allowed: ${allowed}`);
}

function toNumber(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) {
        throw new Error(`not a number: ${v}`);
    }
    return n;
}

/**
 * Build the command bytes for a writable state.
 *
 * @param {string} key state name (power, level, lowpass, phase180, input, autoPower, led, raw)
 * @param {unknown} value state value
 * @returns {number[]} bytes to write
 */
function encode(key, value) {
    switch (key) {
        case 'power':
            return [0x1f, 0x01, toBool(value) ? 0x00 : 0x01];
        case 'level': {
            const db = clamp(Math.round(toNumber(value)), LEVEL_MIN, LEVEL_MAX);
            return [0x0b, 0x01, db - LEVEL_MIN];
        }
        case 'lowpass': {
            const hz = clamp(toNumber(value), LOWPASS_MIN, LOWPASS_MAX);
            return [0x29, 0x01, Math.round((hz - LOWPASS_MIN) / 5)];
        }
        case 'phase180':
            return [0xa5, 0x01, toBool(value) ? 0x01 : 0x00];
        case 'input':
            return [0x0f, 0x01, toEnum(value, INPUTS)];
        case 'autoPower':
            return [0x1b, 0x01, toBool(value) ? 0x01 : 0x00];
        case 'led':
            return [0x45, 0x01, toEnum(value, LED_MODES)];
        case 'raw': {
            const hex = String(value || '').replace(/[\s:]/g, '');
            if (!hex || hex.length % 2 || /[^0-9a-f]/i.test(hex)) {
                throw new Error(`invalid hex string: ${value}`);
            }
            return [...Buffer.from(hex, 'hex')];
        }
        default:
            throw new Error(`state is not writable: ${key}`);
    }
}

/**
 * Decode one notification.
 *
 * @param {Buffer|number[]} data notification payload
 * @returns {{states: Record<string, boolean|number>, firmware?: {index: number, text: string}}} decoded values
 */
function parse(data) {
    const b = Buffer.from(data);
    const result = { states: {} };
    if (b.length < 3) {
        return result;
    }
    const cmd = b[0];
    const val = b[2];
    switch (cmd) {
        case 0x02:
            if (b.length >= 4) {
                result.firmware = { index: val, text: b.subarray(3).toString('latin1').replace(/\0/g, '').trim() };
            }
            break;
        case 0x1e:
            result.states.power = val === 0;
            break;
        case 0x0a:
            result.states.level = val + LEVEL_MIN;
            break;
        case 0x28:
            result.states.lowpass = LOWPASS_MIN + 5 * val;
            break;
        case 0xa4:
            result.states.phase180 = val === 1;
            break;
        case 0xe4:
            result.states.roomEq = val === 1;
            break;
        case 0x0e:
            if (val in INPUTS) {
                result.states.input = val;
            }
            break;
        case 0x1a:
            result.states.autoPower = val === 1;
            break;
        case 0x44:
            if (val in LED_MODES) {
                result.states.led = val;
            }
            break;
    }
    return result;
}

/**
 * Does a BLE device name look like a Nubert device?
 *
 * @param {string} name advertised name
 */
function isNubert(name) {
    return /nubert|nupro|x-sub/i.test(String(name || ''));
}

function hex(data) {
    return Buffer.from(data)
        .toString('hex')
        .replace(/(..)(?!$)/g, '$1 ');
}

/**
 * In firmware sleep (Auto Power, no input signal) the sub confirms a switch-off but ignores it
 * and plays again with the next signal. Sleep and "off" both report 1e 01 01, so the sub is
 * woken up first unless our own last command already switched it off.
 *
 * @param {boolean} on requested power state
 * @param {'on'|'off'|null} lastPower last known power state (null = unknown)
 * @returns {boolean} true if the sub has to be woken up before switching off
 */
function needsWake(on, lastPower) {
    return !on && lastPower !== 'off';
}

module.exports = {
    needsWake,
    CHARACTERISTIC,
    PASSWORD_REQ,
    INDICATION_ON,
    FIRMWARE_REQ,
    STATUS_REQ,
    INPUTS,
    LED_MODES,
    LEVEL_MIN,
    LEVEL_MAX,
    LOWPASS_MIN,
    LOWPASS_MAX,
    encode,
    parse,
    hex,
    isNubert,
};
