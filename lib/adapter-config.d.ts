// Types of the instance settings (io-package.json "native"), used by the type check.
export {};

declare global {
    namespace ioBroker {
        interface AdapterConfig {
            mac: string;
            hci: string;
            /** direct = own Bluetooth controller (BlueZ), gateway = through the ble-gateway adapter */
            source: 'direct' | 'gateway';
            /** ble-gateway instance, e.g. ble-gateway.0 */
            gatewayInstance: string;
            readbackDelay: number;
            idleDisconnect: number;
            characteristic: string;
        }
    }
}
