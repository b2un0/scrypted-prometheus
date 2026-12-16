import sdk, { DeviceProvider, HttpRequest, HttpRequestHandler, HttpResponse, ScryptedDeviceBase, ScryptedDeviceType, ScryptedInterface, ScryptedNativeId } from '@scrypted/sdk';
const { deviceManager } = sdk;

class FakeCam extends ScryptedDeviceBase {
    constructor(nativeId: string) { super(nativeId); }
}

// Fake cameras with ObjectDetector/MotionSensor/Online; /public/emit?cam=x&cls=person&n=2 fires events
export default class Fixture extends ScryptedDeviceBase implements DeviceProvider, HttpRequestHandler {
    constructor(nativeId?: string) {
        super(nativeId);
        this.setup();
    }
    async setup() {
        await deviceManager.onDevicesChanged({
            devices: ['cam-front', 'cam-garden'].map(n => ({
                nativeId: n, name: n, type: ScryptedDeviceType.Camera,
                interfaces: [ScryptedInterface.ObjectDetector, ScryptedInterface.MotionSensor, ScryptedInterface.Online],
            })),
        });
        for (const n of ['cam-front', 'cam-garden']) this.cam(n).online = true;
    }
    cam(n: string) { return sdk.systemManager.getDeviceByName<any>(n) ? deviceManager.getDeviceState(n)! : deviceManager.getDeviceState(n)!; }
    async getDevice(nativeId: ScryptedNativeId) { return new FakeCam(nativeId!); }
    async releaseDevice() { }
    async onRequest(req: HttpRequest, res: HttpResponse) {
        const q = new URLSearchParams((req.url || '').split('?')[1] || '');
        const n = q.get('cam') || 'cam-front';
        const act = q.get('act') || 'detect';
        if (act === 'setting') {
            const dev = sdk.systemManager.getDeviceByName<any>('Prometheus Metrics');
            await dev.putSetting(q.get('k')!, q.get('v')!);
            res.send('ok');
            return;
        }
        const st = deviceManager.getDeviceState(n)!;
        if (act === 'detect') {
            const classes = (q.get('cls') || 'person').split(',');
            await deviceManager.onDeviceEvent(n, ScryptedInterface.ObjectDetector, {
                timestamp: Date.now(), detectionId: 'x',
                detections: classes.map(c => ({ className: c, score: 0.9 })),
            });
        } else if (act === 'motion') {
            st.motionDetected = q.get('v') === '1';
        } else if (act === 'online') {
            st.online = q.get('v') === '1';
        }
        res.send('ok');
    }
}
