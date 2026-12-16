# scrypted-prometheus

Prometheus metrics for [Scrypted](https://www.scrypted.app/): detections per camera and class, motion, online state and plugin health. No external service, one HTTP endpoint.

## Install

```sh
npm install
npx scrypted-webpack
npx scrypted-deploy <scrypted-host>
```

Or upload `out/plugin.zip` via `POST /web/component/script/setup` + `/deploy`. Not published on npm.

## Scrape

The plugin serves `GET /metrics` on its own port (default `9464`), independent of the Scrypted web server and any reverse proxy in front of it.

```yaml
scrape_configs:
  - job_name: scrypted
    static_configs:
      - targets: ["scrypted-host:9464"]
    # authorization: { credentials: "<token>" }   # if a token is set
```

Without a token the port is open to everyone who can reach the host. Set a Bearer token in the plugin settings, or restrict the port on the host firewall.

## Metrics

| Metric | Type | Labels |
|---|---|---|
| `scrypted_detections_total` | counter | `camera`, `class` |
| `scrypted_detection_events_total` | counter | `camera` |
| `scrypted_detection_events_per_second` | gauge | `camera` |
| `scrypted_last_detection_timestamp_seconds` | gauge | `camera` |
| `scrypted_motion` | gauge | `device` |
| `scrypted_motion_events_total` | counter | `device` |
| `scrypted_device_online` | gauge | `device`, `type` |
| `scrypted_plugin_installed` | gauge | `plugin` |
| `scrypted_plugin_running` | gauge | `plugin` |
| `scrypted_plugin_restarts_observed_total` | counter | `plugin` |
| `scrypted_plugin_up` | gauge | – |
| `scrypted_scrape_duration_seconds` | gauge | – |
| `scrypted_metrics_plugin_start_time_seconds` | gauge | – |

Example output:

```
scrypted_detections_total{camera="driveway",class="person"} 12
scrypted_last_detection_timestamp_seconds{camera="driveway"} 1.797428548e+09
scrypted_motion{device="driveway"} 0
scrypted_device_online{device="driveway",type="Camera"} 1
scrypted_plugin_running{plugin="@scrypted/tensorflow-lite"} 1
```

## Grafana dashboard

[`dashboards/scrypted.json`](dashboards/scrypted.json) (21 panels): plugin and scrape status, detection rate per camera and class, seconds since last detection, motion, camera online state, and Scrypted pod CPU/memory/throttling/restarts.

Import it in Grafana (Dashboards > New > Import) and pick your Prometheus data source. Variables: **Scrape job**, **Scrypted namespace** and **Scrypted pod** (the pod panels use cAdvisor and kube-state-metrics, so they need a Kubernetes setup; the rest works with the plugin metrics alone).

## Settings

- **Metrics port**: default `9464`, `0` disables the dedicated server. Changes apply immediately.
- **Bind address**: default `0.0.0.0`.
- **Also serve on the Scrypted public path**: off by default. Enables `/endpoint/@hektor/scrypted-prometheus/public/metrics` on the Scrypted HTTP server, which is exposed by any reverse proxy in front of it.
- **Watched plugin IDs**: comma separated, default `@scrypted/tensorflow-lite`. Drives the `scrypted_plugin_*` metrics, e.g. to catch a crashing Coral/TFLite plugin.
- **Bearer token**: optional, protects all metrics endpoints.

## Notes

- Devices are labeled by name; renaming a camera starts a new time series.
- At most 40 classes per camera, the rest is counted as `class="other"`.
- Cameras with several mixins may count a detection twice (untested).
- Tested on a Scrypted 0.150 test instance (simulated cameras: port change, token, public path) and in production with 5 real cameras.

## License

MIT
