'use strict';

/*
 * ioBroker.nubert-sub
 * Controls a Nubert X-Sub subwoofer via Bluetooth LE, either with an own controller
 * (BlueZ / D-Bus) or through the ble-gateway adapter (see lib/transport.js).
 *
 * The sub accepts only one BLE connection at a time, so the adapter connects
 * on demand and disconnects shortly afterwards (the vendor app can connect then).
 * Status is read at start-up, after switching on and once some time after the
 * last command. There is no periodic polling.
 */

const utils = require('@iobroker/adapter-core');
const P = require('./lib/protocol');
const NAMES = require('./lib/names');
const { noConnection } = require('./lib/transport');

const MAC_RE = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const CONNECT_ATTEMPTS = 5;
const WAKE_DELAY = 4000; // the sub needs a moment after power-on before it reports values
// Right after a new connection the sub confirms a power command but sometimes does not execute it
// (seen after longer idle times). Waiting a few seconds after connecting avoids that.
const POWER_SETTLE = 5000;

/** @type {Record<string, ioBroker.StateCommon>} */
const STATES = {
    power: {
        type: 'boolean',
        role: 'switch.power',
        read: true,
        write: true,
        name: { en: 'Power (on / standby)', de: 'Ein (an / Standby)' },
    },
    level: {
        type: 'number',
        role: 'level',
        read: true,
        write: true,
        unit: 'dB',
        min: P.LEVEL_MIN,
        max: P.LEVEL_MAX,
        step: 1,
        name: { en: 'Level', de: 'Pegel' },
    },
    lowpass: {
        type: 'number',
        role: 'level',
        read: true,
        write: true,
        unit: 'Hz',
        min: P.LOWPASS_MIN,
        max: P.LOWPASS_MAX,
        step: 5,
        name: { en: 'Low-pass frequency', de: 'Tiefpass-Frequenz' },
    },
    phase180: {
        type: 'boolean',
        role: 'switch',
        read: true,
        write: true,
        name: { en: 'Phase 180°', de: 'Phase 180°' },
    },
    input: {
        type: 'number',
        role: 'media.input',
        read: true,
        write: true,
        states: P.INPUTS,
        name: { en: 'Input', de: 'Eingang' },
    },
    autoPower: {
        type: 'boolean',
        role: 'switch',
        read: true,
        write: true,
        name: { en: 'Auto power (on with signal)', de: 'Auto Power (an bei Signal)' },
    },
    led: {
        type: 'number',
        role: 'level.mode',
        read: true,
        write: true,
        states: P.LED_MODES,
        name: { en: 'LED light', de: 'LED-Licht' },
    },
    roomEq: {
        type: 'boolean',
        role: 'indicator',
        read: true,
        write: false,
        name: { en: 'Room EQ active', de: 'Raum-EQ aktiv' },
    },
    bleConnected: {
        type: 'boolean',
        role: 'indicator',
        read: true,
        write: false,
        name: { en: 'BLE link open right now', de: 'BLE-Verbindung gerade offen' },
    },
    refresh: {
        type: 'boolean',
        role: 'button',
        read: false,
        write: true,
        name: { en: 'Read status now', de: 'Status jetzt lesen' },
    },
    raw: {
        type: 'string',
        role: 'text',
        read: true,
        write: true,
        name: { en: 'Raw command (hex, experts only)', de: 'Rohbefehl (Hex, nur für Experten)' },
    },
    firmware: {
        type: 'string',
        role: 'info.firmware',
        read: true,
        write: false,
        name: { en: 'Firmware', de: 'Firmware' },
    },
    lastReply: {
        type: 'string',
        role: 'text',
        read: true,
        write: false,
        name: { en: 'Last reply (hex)', de: 'Letzte Antwort (Hex)' },
    },
    error: { type: 'string', role: 'text', read: true, write: false, name: { en: 'Last error', de: 'Letzter Fehler' } },
};

class NubertSub extends utils.Adapter {
    constructor(options = {}) {
        super({ ...options, name: 'nubert-sub' });
        this.queue = Promise.resolve();
        /** @type {import('./lib/transport').BleTransport | null} */
        this.transport = null;
        /** @type {import('./lib/transport').BleLink | null} */
        this.conn = null;
        this.connectedAt = 0;
        this.fw = {};
        this.readbackTimer = null;
        this.idleTimer = null;
        this.stopping = false;
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
        this.on('message', this.onMessage.bind(this));
    }

    async onReady() {
        await this.setState('info.connection', false, true);
        await this.createObjects();

        this.transport = this.createTransport();
        await this.transport.init();

        this.mac = String(this.config.mac || '')
            .trim()
            .toUpperCase();
        if (!MAC_RE.test(this.mac)) {
            this.mac = '';
            this.log.warn('No Bluetooth address configured: open the instance settings and press "Search sub"');
            return;
        }
        this.charUuid = String(this.config.characteristic || P.CHARACTERISTIC)
            .trim()
            .toLowerCase();
        // limits also enforced here, the jsonConfig min/max are UI-only
        this.readbackDelay = Math.min(600, Math.max(5, Number(this.config.readbackDelay) || 60)) * 1000;
        this.idleDelay = Math.min(300, Math.max(2, Number(this.config.idleDisconnect) || 5)) * 1000;

        this.subscribeStates('*');
        this.enqueue('start-up', async () => {
            await this.write(P.FIRMWARE_REQ);
            await this.delay(1000);
            await this.write(P.STATUS_REQ);
        });
    }

    /**
     * Own Bluetooth controller (BlueZ) or the ble-gateway adapter, see lib/transport.js.
     *
     * @returns {import('./lib/transport').BleTransport} the transport
     */
    createTransport() {
        if (this.config.source === 'gateway') {
            const { GatewayTransport } = require('./lib/transport-gateway');
            const gateway =
                String(this.config.gatewayInstance || '')
                    .trim()
                    .replace(/^system\.adapter\./, '') || 'ble-gateway.0';
            return new GatewayTransport(this, gateway);
        }
        // node-ble and dbus-next are loaded only here, never in gateway mode
        const { DirectTransport } = require('./lib/transport-direct');
        return new DirectTransport(this, String(this.config.hci || '').trim());
    }

    async createObjects() {
        for (const [id, common] of Object.entries(STATES)) {
            await this.extendObject(id, {
                type: 'state',
                common: { ...common, name: NAMES[id] || common.name },
                native: {},
            });
        }
    }

    // ---------------------------------------------------------------- queue

    /**
     * Run BLE work strictly one after another.
     *
     * @param {string} label for logging
     * @param {() => Promise<void>} fn work to do while connected
     */
    enqueue(label, fn) {
        this.queue = this.queue.then(async () => {
            if (this.stopping) {
                return;
            }
            this.clearTimer(this.idleTimer);
            try {
                await this.ensureConnected();
                await fn();
                await this.setStateChangedAsync('error', '', true);
            } catch (e) {
                if (e.code === 'NO_CONNECTION') {
                    this.log.error(`${label}: ${e.message}`);
                    await this.setState('info.connection', false, true); // instance status turns red
                } else {
                    this.log.warn(`${label}: ${e.message}`);
                }
                await this.setState('error', `${label}: ${e.message}`, true);
                await this.disconnect();
            }
            this.scheduleIdle();
        });
    }

    /**
     * Clear an ioBroker timer if it is set.
     *
     * @param {ioBroker.Timeout | undefined | null} timer timer
     */
    clearTimer(timer) {
        if (timer) {
            this.clearTimeout(timer);
        }
    }

    scheduleIdle() {
        this.clearTimer(this.idleTimer);
        if (this.readbackTimer || !this.conn || this.stopping) {
            return; // stay connected until the pending read-back is done
        }
        this.idleTimer = this.setTimeout(() => {
            this.queue = this.queue.then(() => this.disconnect());
        }, this.idleDelay);
    }

    scheduleReadback() {
        this.clearTimer(this.readbackTimer);
        this.readbackTimer = this.setTimeout(() => {
            this.readbackTimer = null;
            this.enqueue('read-back', () => this.write(P.STATUS_REQ));
        }, this.readbackDelay);
    }

    // ---------------------------------------------------------------- BLE

    async ensureConnected() {
        if (this.conn) {
            const ok = await this.conn.isConnected().catch(() => false);
            if (ok) {
                return;
            }
            this.conn = null;
        }
        // Bluetooth adapter powered / ble-gateway running
        await this.transport.prepare();
        let last;
        let tries = 0;
        for (let attempt = 1; attempt <= CONNECT_ATTEMPTS && !this.stopping; attempt++) {
            tries = attempt;
            try {
                this.conn = await this.transport.connect(this.mac, this.charUuid, {
                    onData: buf => this.onNotify(buf),
                    onDisconnect: () => {
                        this.log.debug('BLE disconnected');
                        this.conn = null;
                        this.setState('bleConnected', false, true);
                    },
                });
                await this.setState('bleConnected', true, true);
                await this.setState('info.connection', true, true); // sub reachable: instance status green
                if (attempt > 1) {
                    this.log.info(`BLE connected after ${attempt} attempts`);
                }
                this.log.debug(`BLE connected (attempt ${attempt})`);
                await this.write(P.PASSWORD_REQ);
                await this.delay(500);
                await this.write(P.INDICATION_ON);
                await this.delay(500);
                this.connectedAt = Date.now();
                return;
            } catch (e) {
                last = e;
                if (e.final) {
                    break;
                }
                // BlueZ often aborts the first attempt right away (le-connection-abort-by-local),
                // through the gateway the controller may drop the link while it is set up (HCI 0x02 / 0x3E);
                // a quick retry usually succeeds
                this.log.debug(`Connect attempt ${attempt} failed: ${e.message}`);
                await this.delay(attempt < 3 ? 1000 : 3000);
            }
        }
        throw noConnection(
            `sub not reachable (${tries} attempt${tries === 1 ? '' : 's'}; powered? X-Remote app connected? in range?): ${last && last.message}`,
        );
    }

    async write(bytes) {
        if (!this.conn) {
            throw new Error('not connected');
        }
        const buf = Buffer.from(bytes);
        this.log.debug(`-> ${P.hex(buf)}`);
        await this.conn.write(buf);
    }

    async disconnect() {
        this.clearTimer(this.idleTimer);
        const conn = this.conn;
        this.conn = null;
        if (!conn) {
            return;
        }
        try {
            await conn.close();
        } catch (e) {
            this.log.debug(`disconnect: ${e.message}`);
        }
        await this.setState('bleConnected', false, true);
    }

    onNotify(buf) {
        this.log.debug(`<- ${P.hex(buf)}`);
        this.setState('lastReply', P.hex(buf), true);
        const r = P.parse(buf);
        if (r.firmware && r.firmware.text) {
            this.fw[r.firmware.index] = r.firmware.text;
            const text = Object.keys(this.fw)
                .sort((a, b) => Number(a) - Number(b))
                .map(k => this.fw[k])
                .join('/');
            this.setState('firmware', text, true);
        }
        for (const [id, val] of Object.entries(r.states)) {
            this.setState(id, val, true);
        }
    }

    // ---------------------------------------------------------------- search

    /**
     * Search for Nubert devices (BLE discovery, or the scan of the ble-gateway).
     *
     * @param {number} seconds discovery time
     * @returns {Promise<{mac: string, name: string, rssi: number|null}[]>} found devices, strongest first
     */
    async scan(seconds) {
        const found = await this.transport.scan(seconds, P.isNubert);
        found.sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
        return found;
    }

    /**
     * Run fn after all queued BLE work, without a connection to the sub
     * (the sub does not advertise while connected).
     *
     * @template T
     * @param {() => Promise<T>} fn work
     * @returns {Promise<T>} result of fn
     */
    runDisconnected(fn) {
        const p = this.queue.then(async () => {
            await this.disconnect();
            return fn();
        });
        this.queue = p.then(
            () => {},
            () => {},
        );
        return p;
    }

    async onMessage(obj) {
        if (!obj || typeof obj !== 'object' || !obj.command) {
            return;
        }
        // gattNotify / gattDisconnected pushed by the ble-gateway
        if (this.transport && this.transport.handleMessage(obj)) {
            return;
        }
        const reply = res => obj.callback && this.sendTo(obj.from, obj.command, res, obj.callback);
        if (obj.command !== 'scan') {
            reply({ error: `unknown command ${obj.command}` });
            return;
        }
        try {
            const found = await this.runDisconnected(() => this.scan(10));
            this.log.info(
                `Search: ${found.length ? found.map(d => `${d.name} ${d.mac}`).join(', ') : 'nothing found'}`,
            );
            if (!found.length) {
                // admin shows the translated text from jsonConfig "error.notFound"
                reply({ error: 'notFound' });
                return;
            }
            const list = found.map(d => `${d.name} (${d.mac}${d.rssi !== null ? `, ${d.rssi} dBm` : ''})`).join(', ');
            // admin shows the text from jsonConfig "result.found" with %s replaced by args
            reply({
                native: { mac: found[0].mac },
                saveConfig: true,
                result: 'found',
                args: [`${found[0].name} ${found[0].mac}`, list],
            });
        } catch (e) {
            this.log.warn(`Search failed: ${e.message}`);
            reply({ error: e.message });
        }
    }

    // ---------------------------------------------------------------- ioBroker

    onStateChange(id, state) {
        // alive state of the ble-gateway (gateway mode only)
        if (this.transport) {
            this.transport.handleStateChange(id, state);
        }
        if (!state || state.ack || !this.mac || !id.startsWith(`${this.namespace}.`)) {
            return;
        }
        const key = id.split('.').pop();
        if (key === 'refresh') {
            this.enqueue('refresh', () => this.write(P.STATUS_REQ));
            return;
        }
        let bytes;
        try {
            bytes = P.encode(key, state.val);
        } catch (e) {
            this.log.warn(`${key}: ${e.message}`);
            return;
        }
        this.log.debug(`command ${key} = ${state.val}`);
        this.scheduleReadback();
        this.enqueue(key, async () => {
            if (key === 'power') {
                const wait = this.connectedAt + POWER_SETTLE - Date.now();
                if (wait > 0) {
                    this.log.debug(`waiting ${wait} ms after connecting before switching`);
                    await this.delay(wait);
                }
            }
            await this.write(bytes);
            if (key === 'power' && bytes[2] === 0x00) {
                await this.delay(WAKE_DELAY);
                await this.write(P.STATUS_REQ);
            }
        });
    }

    onUnload(callback) {
        this.stopping = true;
        this.clearTimer(this.readbackTimer);
        this.clearTimer(this.idleTimer);
        // no timer here: adapter timers are already stopped during unload;
        // js-controller terminates the process if the disconnect should hang
        this.disconnect()
            .catch(() => {})
            .then(() => this.transport && this.transport.destroy())
            .catch(() => {})
            .finally(() => callback());
    }
}

if (require.main !== module) {
    module.exports = options => new NubertSub(options);
} else {
    new NubertSub();
}
