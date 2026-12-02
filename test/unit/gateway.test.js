'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const P = require('../../lib/protocol');

const MAC = 'AA:BB:CC:DD:EE:FF';
const CHAR = P.CHARACTERISTIC; // dc968ed5-ed46-43d9-8562-ae5984e55e40
const CHAR_SHORT = 'dc968ed5ed4643d98562ae5984e55e40'; // how the gateway reports it
const ALIVE = 'system.adapter.ble-gateway.0.alive';

/**
 * Stand-in for the ble-gateway instance: answers the commands sent with sendTo.
 *
 * @param {boolean} alive whether the gateway runs
 */
function fakeGateway(alive = true) {
    let counter = 0;
    const gw = {
        alive,
        /** @type {{ command: string, message: any }[]} */
        calls: [],
        answers: {
            gattConnect: msg => ({
                ok: true,
                connectionId: `gatt${++counter}`,
                address: msg.address,
                characteristics: [{ serviceUuid: 'abcd', uuid: CHAR_SHORT, properties: ['notify'] }],
            }),
            gattSubscribe: () => ({ ok: true }),
            gattWrite: () => ({ ok: true }),
            gattDisconnect: () => ({ ok: true }),
            unsubscribe: () => ({ ok: true }),
            scan: () => [],
        },
        sendTo(instance, command, message, cb) {
            assert.equal(instance, 'ble-gateway.0');
            gw.calls.push({ command, message });
            const answer = gw.answers[command];
            setImmediate(() => cb && cb(answer ? answer(message) : { error: `unknown command ${command}` }));
        },
        commands: name => gw.calls.filter(c => c.command === name),
        writes: () => gw.commands('gattWrite').map(c => c.message.data),
    };
    return gw;
}

/**
 * The parts of the ioBroker adapter the transport and main.js use.
 *
 * @param {ReturnType<typeof fakeGateway>} gw fake gateway
 */
function adapterApi(gw) {
    return {
        namespace: 'nubert-sub.0',
        log: { debug() {}, info() {}, warn() {}, error() {} },
        sendTo: (...args) => gw.sendTo(...args),
        subscribeForeignStatesAsync: async () => {},
        unsubscribeForeignStatesAsync: async () => {},
        getForeignStateAsync: async id => (id === ALIVE ? { val: gw.alive } : null),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: t => clearTimeout(t),
        delay: async () => {},
    };
}

const { GatewayTransport } = require('../../lib/transport-gateway');

async function transport(gw = fakeGateway()) {
    const t = new GatewayTransport(/** @type {any} */ (adapterApi(gw)), 'ble-gateway.0');
    await t.init();
    return t;
}

const noHandlers = { onData() {}, onDisconnect() {} };

test('gateway: connect, notify, write without response, close', async () => {
    const gw = fakeGateway();
    const t = await transport(gw);
    await t.prepare();
    const received = [];
    let dropped = 0;
    const link = await t.connect(MAC, CHAR, {
        onData: d => received.push(d.toString('hex')),
        onDisconnect: () => dropped++,
    });

    assert.deepEqual(gw.commands('gattConnect')[0].message, {
        address: 'aa:bb:cc:dd:ee:ff',
        discoverTimeoutMs: 15000,
        connectTimeoutMs: 15000,
    });
    assert.equal(gw.commands('gattSubscribe')[0].message.characteristic, CHAR);
    assert.equal(await link.isConnected(), true);

    await link.write(Buffer.from([0x82, 0x00]));
    assert.deepEqual(gw.commands('gattWrite')[0].message, {
        connectionId: 'gatt1',
        characteristic: CHAR,
        service: undefined,
        data: '8200',
        withoutResponse: true,
    });

    const msg = {
        command: 'gattNotify',
        message: { connectionId: 'gatt1', service: 'abcd', characteristic: CHAR_SHORT, data: '1e0100' },
    };
    assert.equal(t.handleMessage(/** @type {any} */ (msg)), true);
    assert.deepEqual(received, ['1e0100']);
    assert.equal(t.handleMessage(/** @type {any} */ ({ command: 'scan' })), false);

    await link.close();
    assert.equal(gw.commands('gattDisconnect')[0].message.connectionId, 'gatt1');
    assert.equal(await link.isConnected(), false);
    assert.equal(dropped, 0, 'own close is no link loss');
});

test('gateway: gattDisconnected and a stopped gateway count as a dropped link', async () => {
    const gw = fakeGateway();
    const t = await transport(gw);
    let dropped = 0;
    const handlers = { onData() {}, onDisconnect: () => dropped++ };

    const a = await t.connect(MAC, CHAR, handlers);
    t.handleMessage(
        /** @type {any} */ ({ command: 'gattDisconnected', message: { connectionId: 'gatt1', reason: 'x' } }),
    );
    assert.equal(dropped, 1);
    assert.equal(await a.isConnected(), false);

    const b = await t.connect(MAC, CHAR, handlers);
    t.handleStateChange(ALIVE, /** @type {any} */ ({ val: false, ack: true }));
    assert.equal(dropped, 2);
    assert.equal(await b.isConnected(), false);
});

test('gateway: the link of a failed earlier attempt is closed before connecting again', async () => {
    const gw = fakeGateway();
    const t = await transport(gw);
    await t.connect(MAC, CHAR, noHandlers);
    await t.connect(MAC, CHAR, noHandlers);
    assert.deepEqual(
        gw.calls.map(c => c.command),
        ['gattConnect', 'gattSubscribe', 'gattDisconnect', 'gattConnect', 'gattSubscribe'],
    );
    assert.equal(gw.commands('gattDisconnect')[0].message.connectionId, 'gatt1');
});

test('gateway: connect errors are final only where a retry makes no sense', async () => {
    const gw = fakeGateway();
    const t = await transport(gw);

    gw.answers.gattConnect = () => ({ error: 'aa:bb:cc:dd:ee:ff not seen within 15000 ms' });
    await assert.rejects(t.connect(MAC, CHAR, noHandlers), e => {
        assert.equal(e.message, `${MAC} not found during 15 s search`);
        assert.equal(e.final, true);
        return true;
    });

    // HCI 0x3E: retried by main.js
    gw.answers.gattConnect = () => ({ error: 'Connection Failed to be Established' });
    await assert.rejects(t.connect(MAC, CHAR, noHandlers), e => {
        assert.equal(e.message, 'Connection Failed to be Established');
        assert.equal(e.final, undefined);
        return true;
    });
});

test('gateway: missing characteristic closes the connection', async () => {
    const gw = fakeGateway();
    const t = await transport(gw);
    gw.answers.gattConnect = msg => ({ ok: true, connectionId: 'gatt7', address: msg.address, characteristics: [] });
    await assert.rejects(t.connect(MAC, CHAR, noHandlers), /characteristic .* not found/);
    assert.equal(gw.commands('gattDisconnect')[0].message.connectionId, 'gatt7');
    assert.equal(gw.commands('gattSubscribe').length, 0);
});

test('gateway: waits for the gateway to run', async () => {
    const gw = fakeGateway(false);
    const t = await transport(gw);
    assert.equal(await t.waitAlive(20), false);

    const ready = t.prepare();
    t.handleStateChange(ALIVE, /** @type {any} */ ({ val: true, ack: true }));
    await ready;
});

test('gateway: search uses the gateway scan and keeps Nubert devices only', async () => {
    const gw = fakeGateway();
    const t = await transport(gw);
    gw.answers.scan = () => [
        { address: 'aa:bb:cc:dd:ee:ff', localName: 'nubert X-Sub', rssi: -60 },
        { address: '11:22:33:44:55:66', localName: 'Govee_1234', rssi: -40 },
        { address: '22:33:44:55:66:77', localName: '', rssi: -50 },
    ];
    const found = await t.scan(10, P.isNubert);
    assert.deepEqual(gw.commands('scan')[0].message, { duration: 10000 });
    assert.deepEqual(found, [{ mac: MAC, name: 'nubert X-Sub', rssi: -60 }]);

    t.handleStateChange(ALIVE, /** @type {any} */ ({ val: false, ack: true }));
    await assert.rejects(t.scan(10, P.isNubert), /ble-gateway.0 is not running/);
});

test('main.js over the gateway: start-up, notifications, link loss, gateway restart, unload', async () => {
    const gw = fakeGateway();

    // replace @iobroker/adapter-core by a minimal adapter
    class FakeAdapter extends EventEmitter {
        constructor(options) {
            super();
            Object.assign(this, adapterApi(gw), {
                // adapter timers (idle disconnect, read-back, waiting for the gateway) never fire in this test
                setTimeout: () => ({}),
                clearTimeout: () => {},
            });
            this.config = options.config;
            this.states = {};
        }
        async setState(id, val) {
            this.states[id] = val;
        }
        async setStateChangedAsync(id, val) {
            this.states[id] = val;
        }
        async extendObject() {}
        subscribeStates() {}
    }
    const coreId = require.resolve('@iobroker/adapter-core');
    require.cache[coreId] = /** @type {any} */ ({
        id: coreId,
        filename: coreId,
        loaded: true,
        exports: { Adapter: FakeAdapter },
    });

    const a = require('../../main.js')({
        config: {
            mac: MAC.toLowerCase(),
            characteristic: CHAR,
            source: 'gateway',
            gatewayInstance: 'ble-gateway.0',
            readbackDelay: 60,
            idleDisconnect: 5,
        },
    });

    // start-up: connect, handshake, firmware and status request
    await a.onReady();
    await a.queue;
    assert.equal(gw.commands('gattConnect').length, 1);
    assert.deepEqual(gw.writes(), ['8200', '4d0101', '0200', Buffer.from(P.STATUS_REQ).toString('hex')]);
    assert.equal(a.states.bleConnected, true);
    assert.equal(a.states['info.connection'], true);
    assert.equal(a.states.error, '');

    // notification -> states
    await a.onMessage({
        command: 'gattNotify',
        message: { connectionId: 'gatt1', service: 'abcd', characteristic: CHAR_SHORT, data: '1e0100' },
    });
    assert.equal(a.states.power, true);
    assert.equal(a.states.lastReply, '1e 01 00');

    // link lost: the next command connects again
    await a.onMessage({ command: 'gattDisconnected', message: { connectionId: 'gatt1', reason: 'timeout' } });
    assert.equal(a.conn, null);
    assert.equal(a.states.bleConnected, false);
    a.onStateChange('nubert-sub.0.power', { val: false, ack: false });
    await a.queue;
    assert.equal(gw.commands('gattConnect').length, 2);
    assert.deepEqual(gw.writes().slice(-1), ['1f0101']);

    // gateway stops: link dropped; a command waits until it runs again
    a.onStateChange(ALIVE, { val: false, ack: true });
    assert.equal(a.conn, null);
    assert.equal(a.states.bleConnected, false);
    a.onStateChange('nubert-sub.0.refresh', { val: true, ack: false });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(gw.commands('gattConnect').length, 2, 'no connect while the gateway is down');
    gw.alive = true;
    a.onStateChange(ALIVE, { val: true, ack: true });
    await a.queue;
    assert.equal(gw.commands('gattConnect').length, 3);
    assert.deepEqual(gw.writes().slice(-1), [Buffer.from(P.STATUS_REQ).toString('hex')]);

    // unload: close the link and unsubscribe from the gateway
    await new Promise(resolve => a.onUnload(resolve));
    assert.equal(gw.commands('gattDisconnect').slice(-1)[0].message.connectionId, 'gatt3');
    assert.deepEqual(gw.commands('unsubscribe').slice(-1)[0].message, {});

    // node-ble / dbus-next were never loaded
    const loaded = Object.keys(require.cache).filter(k => /[\\/]node_modules[\\/](node-ble|dbus-next)[\\/]/.test(k));
    assert.deepEqual(loaded, []);
});
