[HydroMCP](../../README.md) › [Guides](README.md) › Configuration

# Configuration

All settings and API keys go in one `.env` file at the repository root, beside
`docker-compose.yml`. Docker Compose reads it when the containers are built and started, and
passes it into the `hydromcp` container.

Every variable is listed in [`.env.example`](../../.env.example), with its default value and,
for each API key, the page where the key is issued.

## Contents

- [Build and resource settings](#build-and-resource-settings)
- [Server settings](#server-settings)
- [Result size and debugging settings](#result-size-and-debugging-settings)
- [Ports on the host](#ports-on-the-host)

## Build and resource settings

Set these in `.env`, then run
`docker compose up -d --build`.

| Variable | Default | Description |
|---|---|---|
| `HYDRO_MEMORY_LIMIT` | `8g` | Memory available to the `hydromcp` container. The largest raster accepted by the geo service is derived from this limit. Docker must be allowed at least this much memory: on macOS in Docker Desktop's **Settings → Resources**, and on Windows by WSL 2, which gives Docker half of the machine's memory unless `.wslconfig` sets another amount. On a machine with less, lower the limit, for example to `4g`. |
| `HYDRO_TORCH` | `cpu` | PyTorch build installed in the image. The options are compared in the table below. |
| `COMPOSE_FILE` | | Set to `docker-compose.yml;docker-compose.gpu.yml` to give the container access to an NVIDIA GPU. On Linux and macOS, separate the two file names with `:` instead. |

| `HYDRO_TORCH` | Image size | Notes |
|---|---|---|
| `cpu` | ~4.8 GB | PyTorch for the CPU. |
| `gpu` | ~9.2 GB | PyTorch with CUDA. Requires [`docker-compose.gpu.yml`](../../docker-compose.gpu.yml) and the NVIDIA container runtime. Training runs on the GPU when one is present, and on the CPU otherwise. |
| `none` | ~3.9 GB | PyTorch is left out of the image. Calls to `nn.train`, `nn.predict` and `model.noaaLstm` then return an error. |

## Server settings

Set these in `.env`, then run `docker compose up -d` and reconnect the
client.

| Variable | Default | Description |
|---|---|---|
| `HYDRO_KEY_<SOURCE>` | | API key for one source. The exact variable name for each source that needs a key is given by `describe_datasource`. |
| `HYDRO_JOB_WAIT_S` | `30` | Seconds after which a tool call continues in the background as an asynchronous job. Its progress and result are then available through `check_job`. |
| `HYDRO_MAP_TILES` | `esri-topo` | Base map for `make_map`. One of `esri-topo`, `esri-imagery`, `osm`, `usgs-topo`, `usgs-imagery` or `none`, or an `https` tile URL template with `{z}`, `{x}` and `{y}`. The credit line for a custom template goes in `HYDRO_MAP_TILES_ATTRIBUTION`. |
| `HYDRO_GEO_WORKERS` | `4` | Number of geo ops run in parallel, each in its own worker process. With `0`, ops run one at a time inside the service process. |
| `HYDRO_GEO_OP_TIMEOUT_MS` | `115000` | Time limit for one geo op inside the geo service, in milliseconds. |
| `GEO_OP_TIMEOUT_MS` | `120000` | Maximum wait for one geo op on the MCP server side, in milliseconds. Keep it above `HYDRO_GEO_OP_TIMEOUT_MS`, so that a time-out is reported by the geo service first. For long model runs, raise both values together with the client's tool timeout. |
| `HYDRO_NN_THREADS` | all available cores | Number of CPU threads for one neural network run. |
| `HYDRO_GC_IDLE_DAYS` | `30` | Days of inactivity after which a session and its blobs (stored result files) are deleted by the `gc` cleanup script. The script runs once a day, or every hour for a value under 1, with the first run one interval after the container starts. 0 or a negative value turns the automatic runs off. See [Removing old sessions and blobs](removing-old-sessions.md). |

## Result size and debugging settings

These settings also go in `.env`.

| Variable | Default | Description |
|---|---|---|
| `HYDRO_INLINE_MAX_BYTES` / `HYDRO_INLINE_MAX_ELEMENTS` | `2048` / `200` | A result larger than either limit, in bytes or in array elements, is stored and returned as a handle. A smaller result is returned directly in the reply. |
| `HYDRO_MAP_PIXELS` / `HYDRO_MAP_VALUE_PIXELS` | `1024` / `256` | Longest side, in pixels, of a raster's image on the map (first value) and of the grid of values shown when the pointer hovers over the map (second value). |
| `HYDRO_MAP_REPLY_MAX_CHARS` | `100000` | Largest map image in a `make_map` reply, in base64 characters. A larger map is downscaled in the reply and stored at full size. |
| `HYDRO_CARD_FILE_MAX_BYTES` | `16777216` | Largest file sent directly by a data card's Download button. Larger files are offered as a link. |
| `HYDRO_SEED_ON_START` | `1` | With `1`, the data-source catalog is loaded into the database at container start. `0` skips this step. |
| `HYDRO_DEMO_JOBS` | unset | Set to `1` to list `hydromcp:job.demo`, a test job for trying `check_job`. |
| `HYDRO_TRACE_MCP` | unset | Set to `1` to log each client request to `_trace/mcp.log` in the results folder. Each log entry contains the method, the tool and the reply size. Arguments and results are left out. |

`DATABASE_URL`, `HYDRO_BLOB_ROOT` and `GEO_CONTAINER_URL` are set in `docker-compose.yml`, and
those values take precedence over `.env`.

## Ports on the host

Two ports are published on the host, both bound to `127.0.0.1` so that they are reachable from
this machine alone. This binding is necessary because requests to the geo service are
unauthenticated.

| Port | Service |
|---|---|
| `8808` | Geo service |
| `5433` | PostgreSQL. Connect with `psql postgres://postgres:postgres@localhost:5433/hydromcp`. |
