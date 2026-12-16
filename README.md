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

```yaml
scrape_configs:
  - job_name: scrypted
    metrics_path: /endpoint/@hektor/scrypted-prometheus/public/metrics
    scheme: http
    static_configs:
      - targets: ["scrypted-host:11080"]
    # authorization: { credentials: "<token>" }   # if a token is set
```

The `public` path needs no Scrypted login. **Set a Bearer token in the plugin settings** unless Scrypted is only reachable from a trusted network.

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

## Settings

- **Watched plugin IDs**: comma separated, default `@scrypted/tensorflow-lite`. Drives the `scrypted_plugin_*` metrics, e.g. to catch a crashing Coral/TFLite plugin.
- **Bearer token**: optional, protects the metrics endpoint.

## Notes

- Devices are labeled by name; renaming a camera starts a new time series.
- At most 40 classes per camera, the rest is counted as `class="other"`.
- Cameras with several mixins may count a detection twice (untested).
- Tested against a Scrypted 0.150 test instance with simulated cameras only.

## License

MIT
