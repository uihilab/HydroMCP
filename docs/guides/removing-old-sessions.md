[HydroMCP](../../README.md) › [Guides](README.md) › Removing old sessions and blobs

# Removing old sessions and blobs

A new session is created for each client connection. Each result stored in a session is saved
as a blob, a file in the results folder `packages/mcp-server/_blobs`, and the session's history
is kept in the database. Sessions and their blobs remain until they are deleted with the `gc`
script, so the results folder grows with use. The script can run in two ways.

- **Automatically**, once a day, with the first run one day after the container starts.
  Sessions idle for 30 days or more are deleted in each run, together with their blobs.
- **By hand**, with the commands in
  [Previewing and deleting old sessions](#previewing-and-deleting-old-sessions), to preview a
  cleanup or to use a different cutoff.

## What `gc` deletes

The cutoff for each run is `--idle-days` days before the current date, 30 days by default. A
session whose last activity falls before the cutoff is deleted from the database, and its blobs
are deleted from the results folder. Sessions active after the cutoff keep their blobs. The
following leftovers are also deleted in each run.

- Blob folders whose session is already gone from the database.
- Scratch files from geo ops in `_geo_in` and `_geo_out` that are more than a day old.
- Job records for jobs that ended before the cutoff or whose session is gone.

## Changing the automatic runs

The number of idle days before deletion is set with `HYDRO_GC_IDLE_DAYS` in
`.env` at the repository root. Run `docker compose up -d` after changing it.

```bash
HYDRO_GC_IDLE_DAYS=30   # days a session must be idle before it is deleted (default 30)
```

How often `gc` runs also depends on this value.

| `HYDRO_GC_IDLE_DAYS` | Automatic runs |
|---|---|
| 1 or more | Once a day, the first run one day after the container starts |
| Above 0 and under 1, such as `0.5` | Every hour, the first run one hour after the container starts, so that a session is deleted within an hour of passing the cutoff |
| 0 or a negative value | Off. Cleanup is then left to the commands below. |

Sessions past the cutoff are permanently deleted in each automatic run, together with their
blobs, so set `HYDRO_GC_IDLE_DAYS` long enough to keep the results you still need. Each run is
recorded in the container's log, visible with `docker compose logs hydromcp`. After a failed
run, the container keeps running, and `gc` runs again at the next scheduled time.

## Previewing and deleting old sessions

Run both commands while the `hydromcp` container is running.

1. Preview the sessions and blobs past the cutoff, with their total size. By default, they are
   only listed.

   ```bash
   docker exec hydromcp node packages/mcp-server/scripts/gc.ts
   ```

2. Delete them by adding `--apply`. This example also moves the cutoff to 60 days.

   ```bash
   docker exec hydromcp node packages/mcp-server/scripts/gc.ts --idle-days 60 --apply
   ```

With the same cutoff, the first command also serves as a preview of the next automatic run.

The script's source is in
[`packages/mcp-server/scripts/gc.ts`](../../packages/mcp-server/scripts/gc.ts). The automatic
runs are scheduled in
[`packages/mcp-server/scripts/gc-schedule.ts`](../../packages/mcp-server/scripts/gc-schedule.ts),
which is started from [`containers/start.sh`](../../containers/start.sh).

See also [Configuration](configuration.md) for the other settings, and [Troubleshooting](troubleshooting.md).
