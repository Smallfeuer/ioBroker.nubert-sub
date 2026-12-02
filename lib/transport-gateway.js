'use strict';

/*
 * Gateway transport: the sub is reached through the ble-gateway adapter, which owns
 * the Bluetooth controller and holds the GATT connection for this adapter (commands
 * over the ioBroker message bus, no BlueZ / D-Bus in this process). This lets
 * nubert-sub share one controller with other BLE adapters.
 */

const { BleGatewayClient, BleGatewayTimeoutError } = require('./ble-gateway-client');
const { noConnection, finalError } = require('./transport');

// The sub must show up in the gateway's scan within DISCOVER_TIMEOUT_MS, then the link
// must come up within CONNECT_TIMEOUT_MS. The client waits discover + connect + 15 s
// (= 45 s) for the answer of gattConnect.
const DISCOVER_TIMEOUT_MS = 15000;
const CONNECT_TIMEOUT_MS = 15000;
// How long a connect waits for the gateway instance to run (e.g. both start at boot).
const GATEWAY_WAIT_MS = 20000;
// The gateway's diagnostic scan may first have to open the controller.
const SCAN_ANSWER_MARGIN_MS = 30000;

class GatewayTransport {
    /**
     * @param {ioBroker.Adapter} adapter adapter instance
     * @param {string} gateway gateway instance, e.g. ble-gateway.0
     */
    constructor(adapter, gateway) {
        this.adapter = adapter;
        this.log = adapter.log;
        this.gateway = gateway;
        this.aliveId = `system.adapter.${gateway}.alive`;
        this.client = new BleGatewayClient(adapter, gateway);
        this.alive = false;
        /** @type {((alive: boolean) => void)[]} */
        this.aliveWaiters = [];
        /** @type {import('./ble-gateway-client').BleGattConnection | null} connection of the last attempt */
        this.conn = null;
    }

    /** Start watching whether the gateway runs. */
    async init() {
        await this.adapter.subscribeForeignStatesAsync(this.aliveId);
        const st = await this.adapter.getForeignStateAsync(this.aliveId);
        this.setAlive(!!st?.val);
        this.log.info(`Bluetooth via ${this.gateway}${this.alive ? '' : ' (not running yet)'}`);
    }

    /**
     * gattNotify / gattDisconnected pushed by the gateway.
     *
     * @param {ioBroker.Message} obj message
     */
    handleMessage(obj) {
        return this.client.handleMessage(obj);
    }

    /**
     * The gateway's alive state: the client reports open connections as lost when the gateway stops.
     *
     * @param {string} id state id
     * @param {ioBroker.State | null | undefined} state state
     */
    handleStateChange(id, state) {
        this.client.handleStateChange(id, state);
        if (id === this.aliveId) {
            this.setAlive(!!state?.val);
        }
    }

    async prepare() {
        if (!(await this.waitAlive(GATEWAY_WAIT_MS))) {
            throw noConnection(`${this.gateway} is not running`);
        }
    }

    /**
     * One connect attempt through the gateway.
     *
     * @param {string} mac address of the sub (upper case)
     * @param {string} charUuid characteristic UUID
     * @param {import('./transport').LinkHandlers} handlers callbacks
     * @returns {Promise<import('./transport').BleLink>} the open link
     */
    async connect(mac, charUuid, handlers) {
        // link of an earlier attempt that failed later (handshake): close it, like a stale BlueZ connection
        const stale = this.conn;
        this.conn = null;
        if (stale && stale.isOpen()) {
            this.log.debug(`Closing stale connection ${stale.id} via ${this.gateway}`);
            await stale.disconnect();
        }
        let conn;
        try {
            conn = await this.client.gattConnect(mac, {
                discoverTimeoutMs: DISCOVER_TIMEOUT_MS,
                connectTimeoutMs: CONNECT_TIMEOUT_MS,
            });
        } catch (e) {
            throw mapConnectError(e, mac);
        }
        // also called when the gateway stops; not after our own disconnect()
        conn.onDisconnect(reason => {
            this.log.debug(`${this.gateway}: link to ${mac} lost (${reason})`);
            handlers.onDisconnect();
        });
        try {
            if (!conn.findCharacteristic(charUuid)) {
                throw new Error(`characteristic ${charUuid} not found`);
            }
            await conn.subscribe(charUuid, data => handlers.onData(data));
        } catch (e) {
            await conn.disconnect();
            throw e;
        }
        this.conn = conn;
        return {
            isConnected: async () => conn.isOpen(),
            write: data => conn.write(charUuid, data, true),
            close: () => conn.disconnect(),
        };
    }

    /**
     * Search with the gateway's diagnostic scan.
     *
     * @param {number} seconds scan time
     * @param {(name: string) => boolean} accept which names to report
     * @returns {Promise<import('./transport').FoundDevice[]>} found devices
     */
    async scan(seconds, accept) {
        if (!this.alive) {
            throw new Error(`${this.gateway} is not running`);
        }
        const ms = seconds * 1000;
        /** @type {unknown} */
        const list = await this.client.request('scan', { duration: ms }, ms + SCAN_ANSWER_MARGIN_MS);
        /** @type {import('./transport').FoundDevice[]} */
        const found = [];
        for (const d of Array.isArray(list) ? list : []) {
            const name = String(d?.localName || '');
            if (d?.address && accept(name)) {
                found.push({
                    mac: String(d.address).toUpperCase(),
                    name,
                    rssi: typeof d.rssi === 'number' ? d.rssi : null,
                });
            }
        }
        return found;
    }

    /** Unsubscribe from the gateway; it closes our connections, too. */
    async destroy() {
        const waiters = this.aliveWaiters;
        this.aliveWaiters = [];
        waiters.forEach(w => w(false));
        await this.client.destroy();
    }

    /**
     * Wait until the gateway runs.
     *
     * @param {number} timeoutMs max. wait
     * @returns {Promise<boolean>} true if it runs
     */
    waitAlive(timeoutMs) {
        if (this.alive) {
            return Promise.resolve(true);
        }
        this.log.debug(`Waiting for ${this.gateway} to run (max. ${timeoutMs / 1000} s)`);
        return new Promise(resolve => {
            /** @type {(alive: boolean) => void} */
            const waiter = alive => {
                this.adapter.clearTimeout(timer);
                resolve(alive);
            };
            const timer = this.adapter.setTimeout(() => {
                this.aliveWaiters = this.aliveWaiters.filter(w => w !== waiter);
                resolve(false);
            }, timeoutMs);
            this.aliveWaiters.push(waiter);
        });
    }

    /**
     * @param {boolean} alive whether the gateway runs
     */
    setAlive(alive) {
        this.alive = alive;
        if (alive && this.aliveWaiters.length) {
            const waiters = this.aliveWaiters;
            this.aliveWaiters = [];
            waiters.forEach(w => w(true));
        }
    }
}

/**
 * Mark connect errors after which another attempt makes no sense.
 *
 * @param {unknown} e error of gattConnect
 * @param {string} mac address of the sub
 * @returns {Error} error for main.js
 */
function mapConnectError(e, mac) {
    const msg = (e instanceof Error ? e.message : '') || String(e);
    if (/not seen within/.test(msg)) {
        // the sub did not advertise (switched off, X-Remote app connected, out of range); same wording as direct
        return finalError(`${mac} not found during ${DISCOVER_TIMEOUT_MS / 1000} s search`);
    }
    if (e instanceof BleGatewayTimeoutError || /is not running/.test(msg)) {
        // the gateway did not answer within 45 s or stopped: another attempt would only wait again
        return finalError(msg);
    }
    // e.g. HCI 0x02 / 0x3E (link lost while it was set up): main.js tries again
    return e instanceof Error ? e : new Error(msg);
}

module.exports = { GatewayTransport };
