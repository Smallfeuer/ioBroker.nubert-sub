'use strict';

/*
 * The sub is reached in one of two ways (option "BLE source"):
 *  - direct:  own Bluetooth controller through BlueZ / D-Bus (node-ble), see transport-direct.js
 *  - gateway: through the ble-gateway adapter, which owns the controller and holds the
 *             GATT connection for this adapter, see transport-gateway.js
 * The protocol logic in main.js (queue, handshake, connect retries, states) is the same for both.
 */

/**
 * An open BLE link to the sub.
 *
 * @typedef {object} BleLink
 * @property {() => Promise<boolean>} isConnected whether the link is still up
 * @property {(data: Buffer) => Promise<void>} write write a command (without response)
 * @property {() => Promise<void>} close close the link
 */

/**
 * Callbacks of a link.
 *
 * @typedef {object} LinkHandlers
 * @property {(data: Buffer) => void} onData a notification arrived
 * @property {() => void} onDisconnect the link dropped
 */

/**
 * A device found by the search.
 *
 * @typedef {object} FoundDevice
 * @property {string} mac address, upper case
 * @property {string} name advertised name
 * @property {number | null} rssi signal strength, if known
 */

/**
 * What main.js needs from a transport.
 *
 * @typedef {object} BleTransport
 * @property {() => Promise<void>} init set up (called once in onReady)
 * @property {() => Promise<void>} prepare check the controller or gateway before connecting; throws NO_CONNECTION errors
 * @property {(mac: string, charUuid: string, handlers: LinkHandlers) => Promise<BleLink>} connect one connect attempt;
 *     an error with `final: true` means that another attempt makes no sense
 * @property {(seconds: number, accept: (name: string) => boolean) => Promise<FoundDevice[]>} scan search for devices whose name is accepted
 * @property {(obj: ioBroker.Message) => boolean} handleMessage true if the message was for the transport
 * @property {(id: string, state: ioBroker.State | null | undefined) => void} handleStateChange feed every stateChange in here
 * @property {() => Promise<void>} destroy release everything (onUnload)
 */

/**
 * Error meaning "the sub cannot be reached" (logged as error, instance status red).
 *
 * @param {string} msg message
 */
function noConnection(msg) {
    return Object.assign(new Error(msg), { code: 'NO_CONNECTION' });
}

/**
 * Connect error after which another attempt makes no sense.
 *
 * @param {string} msg message
 */
function finalError(msg) {
    return Object.assign(new Error(msg), { final: true });
}

module.exports = { noConnection, finalError };
