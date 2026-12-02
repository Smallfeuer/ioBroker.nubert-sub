'use strict';

/*
 * Direct transport: own Bluetooth controller through BlueZ / D-Bus (node-ble).
 * main.js loads this file only for "BLE source" = direct, so node-ble and
 * dbus-next are never loaded when the ble-gateway adapter is used.
 */

const { createBluetooth } = require('node-ble');
const { Variant } = require('dbus-next');
const { fixMatchRules } = require('./dbusfix');
const { noConnection, finalError } = require('./transport');

/**
 * D-Bus helper of node-ble objects (not part of the node-ble typings).
 *
 * @typedef {object} BusHelper
 * @property {(name: string, value: unknown) => Promise<void>} set set a D-Bus property
 * @property {(name: string) => Promise<unknown>} prop read a D-Bus property
 * @property {(name: string, ...args: unknown[]) => Promise<unknown>} callMethod call a D-Bus method
 * @property {() => void} removeListeners drop the PropertiesChanged subscription
 */

/**
 * Access node-ble internals that its typings do not declare.
 *
 * @param {object} obj node-ble Bluetooth, Adapter or Device
 * @returns {{ helper: BusHelper, dbus: import('node:events').EventEmitter }} the same object, typed
 */
function bleInternals(obj) {
    return /** @type {{ helper: BusHelper, dbus: import('node:events').EventEmitter }} */ (
        /** @type {unknown} */ (obj)
    );
}

/**
 * Find the characteristic in any primary service.
 *
 * @param {import('node-ble').GattServer} gatt GATT server of the device
 * @param {string} charUuid characteristic UUID (lower case)
 */
async function findCharacteristic(gatt, charUuid) {
    for (const uuid of await gatt.services()) {
        const service = await gatt.getPrimaryService(uuid);
        if ((await service.characteristics()).includes(charUuid)) {
            return service.getCharacteristic(charUuid);
        }
    }
    throw new Error(`characteristic ${charUuid} not found`);
}

class DirectTransport {
    /**
     * @param {ioBroker.Adapter} adapter adapter instance (log, delay)
     * @param {string} hci Bluetooth adapter, e.g. hci1 (empty = default)
     */
    constructor(adapter, hci) {
        this.adapter = adapter;
        this.log = adapter.log;
        this.hci = hci;
        this.bt = null;
        this.destroyBt = null;
        /** @type {import('node-ble').Adapter | null} controller checked by prepare() */
        this.btAdapter = null;
    }

    async init() {
        const ble = createBluetooth();
        this.bt = ble.bluetooth;
        this.destroyBt = ble.destroy;
        // without this an unreachable system D-Bus would crash the adapter
        bleInternals(this.bt).dbus.on('error', e => this.log.warn(`D-Bus: ${e.message}`));
        // dbus-next 0.10.2 never releases signal match rules (see lib/dbusfix.js)
        const dbus = /** @type {unknown} */ (bleInternals(this.bt).dbus);
        fixMatchRules(/** @type {import('./dbusfix').MatchBus} */ (dbus));
    }

    async prepare() {
        const adapter = await this.getBtAdapter();
        if (!(await adapter.isPowered())) {
            throw noConnection(`Bluetooth adapter ${await adapter.getName().catch(() => '')} is not powered`);
        }
        this.btAdapter = adapter;
    }

    /**
     * One connect attempt (after prepare()).
     *
     * @param {string} mac address of the sub (upper case)
     * @param {string} charUuid characteristic UUID (lower case)
     * @param {import('./transport').LinkHandlers} handlers callbacks
     * @returns {Promise<import('./transport').BleLink>} the open link
     */
    async connect(mac, charUuid, handlers) {
        const device = await this.getDevice(this.btAdapter, mac);
        if (await device.isConnected()) {
            // stale BlueZ connection: the sub does not advertise while one exists
            this.log.info('Closing stale BlueZ connection');
            await device.disconnect().catch(() => {});
            await this.adapter.delay(2000);
        }
        await device.connect();
        const gatt = await device.gatt();
        const char = await findCharacteristic(gatt, charUuid);
        char.on('valuechanged', buf => handlers.onData(buf));
        await char.startNotifications();
        device.once('disconnect', () => handlers.onDisconnect());
        return {
            // node-ble declares Promise<string>, but BlueZ's "Connected" property is a boolean
            isConnected: () => /** @type {Promise<boolean>} */ (/** @type {unknown} */ (device.isConnected())),
            write: async buf => {
                if (typeof char.writeValueWithoutResponse === 'function') {
                    await char.writeValueWithoutResponse(buf);
                } else {
                    await char.writeValue(buf, { type: 'command' });
                }
            },
            close: async () => {
                char.removeAllListeners('valuechanged');
                await char.stopNotifications().catch(() => {});
                // node-ble keeps the characteristic's PropertiesChanged subscription otherwise
                bleInternals(char).helper.removeListeners();
                await device.disconnect();
            },
        };
    }

    async getBtAdapter() {
        try {
            return this.hci ? await this.bt.getAdapter(this.hci) : await this.bt.defaultAdapter();
        } catch (e) {
            throw noConnection(`Bluetooth adapter ${this.hci || '(default)'} not available: ${e.message}`);
        }
    }

    /**
     * Use the device BlueZ already knows; discover only if it is unknown.
     * Marking it trusted keeps it known, so later connects need no discovery.
     *
     * @param {import("node-ble").Adapter} adapter node-ble adapter
     * @param {string} mac address of the sub
     */
    async getDevice(adapter, mac) {
        try {
            return await adapter.getDevice(mac);
        } catch {
            this.log.info(`${mac} not known to BlueZ yet, searching (max. 30 s)`);
        }
        const started = !(await adapter.isDiscovering());
        if (started) {
            await adapter.startDiscovery();
        }
        let device;
        try {
            device = await adapter.waitDevice(mac, 30000);
        } catch {
            // retrying makes no sense: the next attempt would search another 30 s
            throw finalError(`${mac} not found during 30 s search`);
        } finally {
            if (started) {
                await adapter.stopDiscovery().catch(() => {});
            }
        }
        await bleInternals(device)
            .helper.set('Trusted', new Variant('b', true))
            .catch(e => this.log.debug(`trust: ${e.message}`));
        return device;
    }

    /**
     * Search for devices (BLE discovery).
     *
     * @param {number} seconds discovery time
     * @param {(name: string) => boolean} accept which names to report
     * @returns {Promise<import('./transport').FoundDevice[]>} found devices
     */
    async scan(seconds, accept) {
        const adapter = await this.getBtAdapter();
        if (!(await adapter.isPowered())) {
            throw new Error('Bluetooth adapter is not powered');
        }
        await bleInternals(adapter)
            .helper.callMethod('SetDiscoveryFilter', { Transport: new Variant('s', 'le') })
            .catch(() => {});
        const started = !(await adapter.isDiscovering());
        if (started) {
            await adapter.startDiscovery();
        }
        try {
            await this.adapter.delay(seconds * 1000);
        } finally {
            if (started) {
                await adapter.stopDiscovery().catch(() => {});
            }
        }
        /** @type {import('./transport').FoundDevice[]} */
        const found = [];
        for (const mac of await adapter.devices()) {
            const dev = await adapter.getDevice(mac).catch(() => null);
            if (!dev) {
                continue;
            }
            const name = await dev.getName().catch(() => dev.getAlias().catch(() => ''));
            if (!accept(name)) {
                continue;
            }
            const rssi = await bleInternals(dev)
                .helper.prop('RSSI')
                .catch(() => null);
            found.push({ mac: mac.toUpperCase(), name, rssi: typeof rssi === 'number' ? rssi : null });
        }
        return found;
    }

    handleMessage() {
        return false;
    }

    handleStateChange() {}

    async destroy() {
        try {
            this.destroyBt && this.destroyBt();
        } catch {
            // ignore
        }
    }
}

module.exports = { DirectTransport };
