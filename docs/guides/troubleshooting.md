[HydroMCP](../../README.md) › [Guides](README.md) › Troubleshooting

# Troubleshooting

Errors and symptoms are listed below with their causes and fixes.

| Problem | Cause and fix |
|---|---|
| `failed to connect to the docker API`, `dockerDesktopLinuxEngine` or `Cannot connect to the Docker daemon` | Docker is not running. Start Docker Desktop, or the Docker service on Linux, wait until it reports that it is running, and run the command again. |
| `port is already allocated` for port 8808 or 5433 when the containers start | Another program, or another copy of HydroMCP, already uses that port. Stop it, or change the host port on the left of `127.0.0.1:8808:8808` or `127.0.0.1:5433:5432` in `docker-compose.yml`. |
| `The container name "/hydromcp" is already in use` | A container from another copy of the repository has the same name. Remove it with `docker rm -f hydromcp`, or run `docker compose down` in the folder of the other copy. |
| `No such container: hydromcp`, or the client fails to connect | Start the containers with `docker compose up -d --build`, then reconnect the client (`/mcp` in Claude Code). |
| Code changes are missing from the running server | The code is copied into the image at build time. Rebuild with `docker compose up -d --build`, then reconnect the client. |
| `geo runtime unavailable` or `gridded data needs the transform container` | The geo service has stopped responding. Check `docker compose ps` and `docker compose logs hydromcp`. Geoprocessing, gridded data, `make_map` and the models require the geo service. Station data, the catalog, charts and most analysis functions remain available while it is down. |
| `requires an API key … Set HYDRO_KEY_<SOURCE>` | Add the key to `.env` at the repository root, run `docker compose up -d`, and reconnect the client. |
| `No catalogued source matched` for every search, or an empty catalog | The catalog failed to load at container start. Look for the error in `docker compose logs hydromcp`, then run `docker compose restart hydromcp`. |
| `EACCES: permission denied`, or a startup error saying the results folder is read-only | Files written by an older image belong to root, and the current image runs as user 10001. Transfer the files to that user with `docker compose run --rm -u 0 --entrypoint chown hydromcp -R 10001:10001 /data/blobs`, then run `docker compose up -d`. |
| `input not found` from a server started on the host | The server on the host and the geo service must share one results folder. Remove `HYDRO_BLOB_ROOT` from `.env` and the client's settings, so that the server uses its default, `packages/mcp-server/_blobs`, which the container mounts; or set it to the absolute path of that folder. |
| A source fails TLS verification inside the container and passes on the host | An intermediate certificate is missing from the source's server. Add that certificate to [`containers/certs/extra-ca.pem`](../../containers/certs/extra-ca.pem) and rebuild the image. |
| The `hydromcp` container restarts during a large geo op, or `docker compose ps` shows it as `restarting` | The container ran out of memory. Give Docker more memory, as described for `HYDRO_MEMORY_LIMIT` in [Configuration](configuration.md), or lower `HYDRO_MEMORY_LIMIT` in `.env` so that the geo service refuses rasters that are too large instead. |
| A tool call times out in the client | Raise the client's tool timeout above 120 seconds, as described in [Connecting a client](connecting-clients.md). |
