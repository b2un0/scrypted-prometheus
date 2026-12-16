import sdk, { EventDetails, HttpRequest, HttpRequestHandler, HttpResponse, ObjectsDetected, ScryptedDeviceBase, ScryptedInterface, Setting, Settings, SettingValue, Readme } from '@scrypted/sdk';
import { Counter, Gauge, Registry } from 'prom-client';
import crypto from 'crypto';
import http from 'http';

const { systemManager } = sdk;

const MAX_CLASSES_PER_CAMERA = 40;
const RATE_WINDOW_MS = 60_000;
const DEFAULT_PORT = 9464;

function safeEq(a: string, b: string) {
    const ba = Buffer.from(a), bb = Buffer.from(b);
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

class PrometheusPlugin extends ScryptedDeviceBase implements HttpRequestHandler, Settings, Readme {
    registry = new Registry();
    classesSeen = new Map<string, Set<string>>();
    recent = new Map<string, number[]>();
    lastPid = new Map<string, number | undefined>();
    pidChanges = new Map<string, number>();
    names = new Map<string, string>();

    detections = new Counter({
        name: 'scrypted_detections_total', help: 'Detected objects per camera and class (from ObjectsDetected events)',
        labelNames: ['camera', 'class'], registers: [this.registry],
    });
    detectionEvents = new Counter({
        name: 'scrypted_detection_events_total', help: 'ObjectsDetected events per camera (rate() = detections per second)',
        labelNames: ['camera'], registers: [this.registry],
    });
    lastDetection = new Gauge({
        name: 'scrypted_last_detection_timestamp_seconds', help: 'Unix time of the last detection event with objects per camera',
        labelNames: ['camera'], registers: [this.registry],
    });
    detectionRate = new Gauge({
        name: 'scrypted_detection_events_per_second', help: 'ObjectsDetected events per second over the last 60s per camera',
        labelNames: ['camera'], registers: [this.registry],
        collect: () => {
            const now = Date.now();
            this.detectionRate.reset();
            for (const [cam, arr] of this.recent) {
                while (arr.length && arr[0] < now - RATE_WINDOW_MS) arr.shift();
                this.detectionRate.set({ camera: cam }, arr.length / (RATE_WINDOW_MS / 1000));
            }
        },
    });
    motionG = new Gauge({
        name: 'scrypted_motion', help: 'MotionSensor state (1 = motion)', labelNames: ['device'], registers: [this.registry],
    });
    motionEvents = new Counter({
        name: 'scrypted_motion_events_total', help: 'Motion start events per device', labelNames: ['device'], registers: [this.registry],
    });
    onlineG = new Gauge({
        name: 'scrypted_device_online', help: 'Online state per device (1 = online, only devices with the Online interface)',
        labelNames: ['device', 'type'], registers: [this.registry],
    });
    pluginPresent = new Gauge({
        name: 'scrypted_plugin_installed', help: 'Watched plugin is installed and its host is known (1/0)',
        labelNames: ['plugin'], registers: [this.registry],
    });
    pluginRunning = new Gauge({
        name: 'scrypted_plugin_running', help: 'Watched plugin has a live worker process (1/0)',
        labelNames: ['plugin'], registers: [this.registry],
    });
    pluginRestarts = new Counter({
        name: 'scrypted_plugin_restarts_observed_total', help: 'Worker pid changes of a watched plugin observed since this plugin started',
        labelNames: ['plugin'], registers: [this.registry],
    });
    up = new Gauge({ name: 'scrypted_plugin_up', help: 'Metrics plugin is running', registers: [this.registry] });
    scrapeDuration = new Gauge({
        name: 'scrypted_scrape_duration_seconds', help: 'Duration of the last metrics collection', registers: [this.registry],
    });
    startTime = new Gauge({
        name: 'scrypted_metrics_plugin_start_time_seconds', help: 'Start time of this plugin', registers: [this.registry],
    });

    constructor(nativeId?: string) {
        super(nativeId);
        this.up.set(1);
        this.startTime.set(Date.now() / 1000);
        // System listeners only receive property changes (motion, online) and ScryptedDevice events.
        // Stateless events (ObjectsDetected) need a per-device listener.
        systemManager.listen((source, details, data) => {
            try {
                if (details.eventInterface === ScryptedInterface.ScryptedDevice) this.syncDetectorListeners();
                else this.onEvent(source?.id, details, data);
            } catch (e) { this.console.error('event error', e); }
        });
        this.syncDetectorListeners();
        this.startServer();
    }

    server?: http.Server;
    serverKey = '';

    startServer() {
        const port = Number(this.storage.getItem('port') || DEFAULT_PORT);
        const host = this.storage.getItem('bindAddress') || '0.0.0.0';
        const key = `${host}:${port}`;
        if (this.server && this.serverKey === key) return;
        this.stopServer();
        if (!port) return; // 0 = standalone server disabled
        const server = http.createServer(async (req, res) => {
            try {
                if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
                if (!this.authorized(req.headers.authorization)) { res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end('unauthorized'); return; }
                const path = (req.url || '/').split('?')[0];
                if (path !== '/metrics' && path !== '/metrics/') { res.writeHead(404).end('not found'); return; }
                await this.refresh();
                const body = await this.registry.metrics();
                res.writeHead(200, { 'Content-Type': this.registry.contentType }).end(req.method === 'HEAD' ? undefined : body);
            } catch (e) {
                this.console.error('scrape failed', e);
                res.writeHead(500).end('error');
            }
        });
        server.on('error', e => this.console.error(`metrics server ${key}`, e));
        server.listen(port, host, () => this.console.log(`metrics server listening on http://${key}/metrics`));
        this.server = server;
        this.serverKey = key;
    }

    stopServer() {
        this.server?.close();
        this.server = undefined;
        this.serverKey = '';
    }

    authorized(header?: string): boolean {
        const token = this.storage.getItem('token');
        if (!token) return true;
        const m = /^Bearer (.+)$/.exec(header || '');
        return !!m && safeEq(m[1], token);
    }

    detectorListeners = new Map<string, { removeListener(): void }>();

    syncDetectorListeners() {
        const state = systemManager.getSystemState();
        const want = new Set<string>();
        for (const [id, props] of Object.entries(state)) {
            const interfaces = (props.interfaces?.value as string[]) || [];
            if (interfaces.includes(ScryptedInterface.ObjectDetector)) want.add(id);
        }
        for (const id of want) {
            if (this.detectorListeners.has(id)) continue;
            const reg = systemManager.listenDevice(id, ScryptedInterface.ObjectDetector, (source, details, data) => {
                try { this.onEvent(id, details, data); } catch (e) { this.console.error('event error', e); }
            });
            this.detectorListeners.set(id, reg);
        }
        for (const [id, reg] of this.detectorListeners) {
            if (!want.has(id)) { reg.removeListener(); this.detectorListeners.delete(id); }
        }
    }

    deviceName(id: string): string {
        const state = systemManager.getSystemState()[id];
        const n = state?.name?.value as string | undefined;
        if (n) this.names.set(id, n);
        return n || this.names.get(id) || id;
    }

    onEvent(id: string | undefined, details: EventDetails, data: any) {
        if (!id) return;
        const iface = details.eventInterface;
        if (iface === ScryptedInterface.ObjectDetector && !details.property) {
            const d = data as ObjectsDetected;
            const cam = this.deviceName(d?.sourceId && systemManager.getSystemState()[d.sourceId] ? d.sourceId : id);
            const list = d?.detections || [];
            this.detectionEvents.inc({ camera: cam });
            const arr = this.recent.get(cam) || [];
            arr.push(Date.now());
            this.recent.set(cam, arr);
            if (!list.length) return;
            this.lastDetection.set({ camera: cam }, Date.now() / 1000);
            let seen = this.classesSeen.get(cam);
            if (!seen) this.classesSeen.set(cam, seen = new Set());
            for (const det of list) {
                let cls = String(det.className || 'unknown').slice(0, 40);
                if (!seen.has(cls)) {
                    if (seen.size >= MAX_CLASSES_PER_CAMERA) cls = 'other'; else seen.add(cls);
                }
                this.detections.inc({ camera: cam, class: cls });
            }
        } else if (iface === ScryptedInterface.MotionSensor && details.property === 'motionDetected') {
            const name = this.deviceName(id);
            const v = !!data;
            this.motionG.set({ device: name }, v ? 1 : 0);
            if (v) this.motionEvents.inc({ device: name });
        }
    }

    watchedPlugins(): string[] {
        const v = this.storage.getItem('watchedPlugins') ?? '@scrypted/tensorflow-lite';
        return v.split(',').map(s => s.trim()).filter(Boolean);
    }

    async refresh() {
        const start = process.hrtime.bigint();
        this.syncDetectorListeners();
        const state = systemManager.getSystemState();
        this.onlineG.reset();
        for (const [id, props] of Object.entries(state)) {
            const name = (props.name?.value as string) || id;
            this.names.set(id, name);
            const interfaces = (props.interfaces?.value as string[]) || [];
            if (interfaces.includes(ScryptedInterface.Online) && props.online) {
                this.onlineG.set({ device: name, type: String(props.type?.value ?? 'unknown') }, props.online.value ? 1 : 0);
            }
            if (interfaces.includes(ScryptedInterface.MotionSensor)) {
                this.motionG.set({ device: name }, props.motionDetected?.value ? 1 : 0);
            }
        }
        let plugins: any;
        try { plugins = await systemManager.getComponent('plugins'); } catch (e) { this.console.warn('plugins component unavailable', e); }
        for (const plugin of this.watchedPlugins()) {
            let installed = 0, running = 0;
            try {
                const info = await plugins.getPluginInfo(plugin);
                installed = 1;
                const pid: number | undefined = info?.pid;
                running = pid ? 1 : 0;
                if (this.lastPid.has(plugin) && pid && this.lastPid.get(plugin) && this.lastPid.get(plugin) !== pid)
                    this.pluginRestarts.inc({ plugin });
                if (pid) this.lastPid.set(plugin, pid);
            } catch (e) {
                // not installed / host missing
            }
            this.pluginPresent.set({ plugin }, installed);
            this.pluginRunning.set({ plugin }, running);
            if (!this.pidChanges.has(plugin)) { this.pluginRestarts.inc({ plugin }, 0); this.pidChanges.set(plugin, 0); }
        }
        this.scrapeDuration.set(Number(process.hrtime.bigint() - start) / 1e9);
    }

    async onRequest(request: HttpRequest, response: HttpResponse): Promise<void> {
        // The Scrypted "public" path is off by default: metrics are served on the dedicated port instead.
        if (this.storage.getItem('publicPath') !== 'true') {
            response.send('disabled, use the metrics port', { code: 404 });
            return;
        }
        const auth = request.headers?.authorization || request.headers?.Authorization || '';
        if (!this.authorized(auth)) {
            response.send('unauthorized', { code: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
            return;
        }
        const path = (request.url || '/').split('?')[0];
        if (!/\/metrics\/?$/.test(path) && path !== '/' && path !== '') {
            response.send('not found', { code: 404 });
            return;
        }
        try {
            await this.refresh();
            response.send(await this.registry.metrics(), { headers: { 'Content-Type': this.registry.contentType } });
        } catch (e) {
            this.console.error('scrape failed', e);
            response.send('error', { code: 500 });
        }
    }

    async getSettings(): Promise<Setting[]> {
        return [
            {
                key: 'port', title: 'Metrics port', type: 'number',
                description: `Dedicated HTTP port for GET /metrics (default ${DEFAULT_PORT}, 0 = disabled).`,
                value: this.storage.getItem('port') || String(DEFAULT_PORT),
            },
            {
                key: 'bindAddress', title: 'Bind address', description: 'Address the metrics port listens on.',
                value: this.storage.getItem('bindAddress') || '0.0.0.0',
            },
            {
                key: 'publicPath', title: 'Also serve on the Scrypted public path', type: 'boolean',
                description: 'Exposes /endpoint/@hektor/scrypted-prometheus/public/metrics on the Scrypted HTTP server (reachable through any reverse proxy in front of Scrypted).',
                value: this.storage.getItem('publicPath') === 'true',
            },
            {
                key: 'watchedPlugins', title: 'Watched plugin IDs', description: 'Comma separated plugin IDs for scrypted_plugin_* metrics.',
                value: this.storage.getItem('watchedPlugins') ?? '@scrypted/tensorflow-lite',
            },
            {
                key: 'token', title: 'Bearer token (optional)', type: 'password',
                description: 'If set, all metrics endpoints require "Authorization: Bearer <token>". Empty = no authentication.',
                value: this.storage.getItem('token') || '',
            },
        ];
    }

    async putSetting(key: string, value: SettingValue): Promise<void> {
        this.storage.setItem(key, String(value ?? ''));
        if (key === 'port' || key === 'bindAddress') this.startServer();
    }

    async getReadmeMarkdown(): Promise<string> {
        return 'Prometheus metrics on a dedicated port: `http://<scrypted-host>:9464/metrics` (change in settings). The Scrypted public path is off by default. Optional Bearer token in settings.';
    }
}

export default PrometheusPlugin;
