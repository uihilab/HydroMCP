# HydroMCP

HydroMCP is an [MCP](https://modelcontextprotocol.io) server for finding, processing, analyzing
and visualizing hydrologic data. Connect it to Claude Code, Claude Desktop, Codex, Cursor or
another MCP client to search 54 data sources, process geospatial data with GDAL, run 90 analysis
functions and hydrologic models, and make charts and maps. It runs locally in Docker.

![HydroMCP architecture: an MCP chat client connects to the MCP server, which works with a geoprocessing server and Postgres, all in Docker containers](docs/images/architecture.png)

## Contents

1. [Features](#1-features)
   1. [Data retrieval](#11-data-retrieval)
   2. [Geoprocessing](#12-geoprocessing)
   3. [Analysis](#13-analysis)
   4. [Models](#14-models)
   5. [Visualization](#15-visualization)
   6. [Asynchronous jobs and provenance](#16-asynchronous-jobs-and-provenance)
2. [Screenshots](#2-screenshots)
3. [Tools](#3-tools)
4. [Getting started](#4-getting-started)
5. [How it works](#5-how-it-works)
6. [Documentation](#6-documentation)
7. [Repository layout](#7-repository-layout)
8. [License](#8-license)

Setup, configuration and development guides are in [docs/guides](docs/guides/).

## 1. Features

### 1.1 Data retrieval

54 data sources can be searched by variable, place and period. The data available includes:

- **Streamflow and water levels.** USGS stream gauges and wells, observed and forecast river
  stage and flow from NOAA's National Water Prediction Service, the National Water Model, the
  Iowa Flood Center, the UK Environment Agency and CUAHSI's observation networks.
- **Precipitation and weather.** Station records (NOAA, Meteostat), gridded analyses and
  reanalyses (PRISM, AORC, NLDAS, MRMS radar, CHIRPS, TAMSAT, NASA POWER, SILO), forecasts
  (NWS, HRRR, ECMWF, Open-Meteo), and national weather services in Europe, Asia and South
  America.
- **Terrain, hydrography and boundaries.** 3DEP elevation, NHDPlus streams and catchments,
  basins and flowlines upstream of a point from NLDI, the Watershed Boundary Dataset, and
  global surface water maps.
- **Soil and water quality.** SoilGrids soil properties, and water quality samples from the
  Water Quality Portal and the UK Environment Agency.
- **Drought and flood hazards.** The US Drought Monitor, drought indices for southern South
  America, FEMA disaster declarations and public assistance projects, and flood damage and mitigation data for
  Iowa communities.
- **Shared datasets and indicators.** Resources on CUAHSI HydroShare, and World Bank
  development and climate indicators by country.

### 1.2 Geoprocessing

- **Rasters.** Reproject, clip to a polygon or a pixel window, mask by value, apply arithmetic
  to one raster or between two, and compute zonal statistics over polygons, such as the mean
  precipitation over a basin.
- **Watersheds and terrain.** Fill sinks, compute D8 flow direction and flow accumulation,
  delineate a watershed from a pour point, and extract a stream network. Compute slope, aspect,
  hillshade, roughness and viewsheds.
- **Gridded files.** Read GRIB, NetCDF and Zarr files: values at a point, one variable at one
  time step as a GeoTIFF, or sums and means over time steps.
- **Vectors.** Buffer, dissolve, find centroids, clip, filter by attribute, join by location and
  reproject layers, and convert between layers and tables.
- **Tables.** Filter, select, sort, group and aggregate, join, pivot and add computed columns.
- **GDAL algorithms.** 72 of GDAL's algorithms are also available, including contours,
  polygonizing, rasterizing, mosaics, reclassification, filling no-data cells, interpolating
  points to a grid and SQL queries on vector layers.

### 1.3 Analysis

- **Statistics.** Descriptive statistics, moving averages, seasonal decomposition,
  autocorrelation, Fourier transforms, regression, bootstrap, the Mann-Kendall trend test, and
  hypothesis tests (t-test, F-test, ANOVA, Mann-Whitney, Wilcoxon signed-rank,
  Anderson-Darling, Kolmogorov-Smirnov).
- **Data preparation.** Find and fill gaps, remove outliers, resample a series to a longer
  time step (hourly to daily, daily to monthly or yearly), and join records end to end.
- **Frequency analysis.** Annual maxima or minima by calendar or water year, a Gumbel,
  lognormal, Log-Pearson III or GEV fit, and quantiles at return periods such as the 100-year
  flood. Distributions can also be evaluated and sampled.
- **Hydrologic methods.** Evapotranspiration (Penman-Monteith, Hargreaves, Thornthwaite,
  Blaney-Criddle, Priestley-Taylor), infiltration (Green-Ampt, Horton, Philip, Smith-Parlange,
  Kostiakov), unit hydrographs, channel routing (Muskingum-Cunge, lag and route, kinematic
  wave, time-area), rating curves, the Standardized Precipitation Index, rainfall event
  detection and intensity-duration-frequency analysis.
- **Goodness of fit.** Nash-Sutcliffe efficiency, coefficient of determination and index of
  agreement, for comparing simulated and observed series.
- **Custom code.** `run_hydrolang_code` runs JavaScript in a sandbox for workflows that the
  functions do not cover.

### 1.4 Models

- **Training your own neural network.** `hydromcp:nn.train` trains an LSTM on your own series,
  for example streamflow from precipitation and temperature. It reports NSE, RMSE and bias on a
  held-out period and stores the trained model, which `hydromcp:nn.predict` then runs on new
  inputs. Training uses PyTorch, on the CPU or an NVIDIA GPU.
- **NOAA's pre-trained streamflow LSTM.** `hydromcp:model.noaaLstm` runs the LSTM from NOAA's
  Next Generation Water Resources Modeling Framework
  ([NOAA-OWP/lstm](https://github.com/NOAA-OWP/lstm)) on a basin, from hourly basin-averaged
  precipitation and temperature. It needs no training.
- **Noah-MP.** `hydromcp:model.noahmp` runs NCAR's land surface model on one column from eight
  weather series, and gives runoff, evapotranspiration, snow and soil moisture over time.

Model inputs come from retrieved data, such as AORC forcing for a basin, or from your own
series. Long training and model runs continue as asynchronous jobs.

### 1.5 Visualization

- **Charts.** `make_chart` draws line, point and bar charts, which can be combined and can use a
  second value axis, as well as pie charts, box plots, histograms and density plots. It plots
  stored series and tables, or several series joined on time. The chart is returned as a PNG,
  and its Vega-Lite specification and SVG are stored.
- **Maps.** `make_map` draws several rasters and vector layers over a base map, such as a DEM,
  a basin boundary, streams and gauges. It also returns a PNG of the map.
- **Views in the chat.** In clients that support
  [MCP Apps](https://github.com/modelcontextprotocol/ext-apps), maps are interactive (zoom,
  layers, coordinates), and data cards and job progress appear inline in the chat. Other
  clients receive the same results as text and images.

### 1.6 Asynchronous jobs and provenance

- **Jobs.** Calls that take longer than 30 seconds, such as model training, large geo ops and
  gridded reads from AORC, the National Water Model and NLDAS, continue in the background as
  jobs. `check_job` reports their progress and returns the result.
- **Handles.** Results are saved to disk and returned as a handle (`ws://<id>`) with a short
  summary, so large data does not pass through the chat. Other tools accept handles as input,
  and `describe_handle` returns a result's kind, units and shape.
- **Analysis scope.** `set_scope` records the question, site, period, quantity, units and
  method of an analysis, and `get_scope` returns them, so later steps work on the same site and
  period.
- **Provenance.** Every tool call is logged with its parameters, input and output handles,
  duration and status. `get_lineage` returns the log for a session, as a record of how each
  result was produced.

## 2. Screenshots

Captured in basic-host, the MCP Apps reference host. Clients with
[MCP Apps](https://github.com/modelcontextprotocol/ext-apps) support show these views inline in
the chat; other clients get the same results as text and images.

<table>
<tr>
<td colspan="2" valign="top">
<img src="docs/images/chat.png" alt="A chat reply with a map of the Seneca Creek watershed, an area comparison table and the method used"><br>
<b>Chat.</b> A reply comparing the watershed delineated from 3DEP elevation data with the NLDI
basin: the map, the areas against the USGS drainage area, and the steps used.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<img src="docs/images/map.png" alt="make_map view of the Seneca Creek watershed over a 3DEP elevation model"><br>
<b>Interactive map.</b> Seneca Creek at Dawsonville, MD (USGS 01645000): 3DEP 10 m elevation,
the NLDI basin boundary (white) and the watershed delineated from the elevation data (red). The
delineated area is 264.2 km²; USGS lists 261.6 km².
</td>
<td width="50%" valign="top">
<img src="docs/images/chart.png" alt="Chart of Potomac River daily discharge, 2020"><br>
<b>Chart.</b> Daily mean discharge of the Potomac River near Washington, D.C.
(USGS 01646500), 2020.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<img src="docs/images/data-card.png" alt="Data card for USGS 01646500 daily discharge, 2020"><br>
<b>Data card.</b> The same series as returned by <code>retrieve_data</code>, with units,
coverage and range.
</td>
<td width="50%" valign="top">
<img src="docs/images/job.png" alt="check_job view of a running job">
<img src="docs/images/job-done.png" alt="check_job view of the finished job"><br>
<b>Job progress.</b> A <code>raster.fillSinks</code> job in <code>check_job</code>, running and
finished.
</td>
</tr>
</table>

## 3. Tools

| Group | Tools |
|---|---|
| Data retrieval | `find_datasource`, `describe_datasource`, `geocode`, `retrieve_data` |
| Geoprocessing | `list_geo_ops`, `describe_geo_op`, `run_geo_op` |
| Analysis and models | `list_analysis_functions`, `describe_analysis_function`, `invoke_analysis_function` |
| Visualization | `make_chart`, `make_map` |
| Code execution | `run_hydrolang_code` (JavaScript with HydroLang, run in a child process) |
| Asynchronous jobs | `check_job` |
| Session and provenance | `ping`, `create_session`, `describe_handle`, `get_scope`, `set_scope`, `get_lineage` |

### 3.1 List, describe, execute

Data sources, geo ops and analysis functions are not exposed as one tool each. Each family has
three tools, used in order:

1. **List** (`find_datasource`, `list_geo_ops`, `list_analysis_functions`): search the family's
   entries by keyword and return short matches.
2. **Describe** (`describe_datasource`, `describe_geo_op`, `describe_analysis_function`): return
   one entry's parameters, accepted values and known pitfalls.
3. **Execute** (`retrieve_data`, `run_geo_op`, `invoke_analysis_function`): run the entry with
   its id and a parameter object.

![List, describe, execute](docs/list-describe-execute.svg)

The 9 tools cover 256 entries (54 data sources, 112 geo ops and 90 analysis functions) with
about 11 KB of tool definitions. Exposing each entry as its own tool would add 256 definitions to
the model's context window. An entry's full details are sent only when it is described, so new
entries don't make the tool list longer. If a call has an invalid parameter, the error names the
parameter, the expected format and the next call to make.

## 4. Getting started

Requirements:

- [Git](https://git-scm.com).
- Docker Desktop (Windows, macOS) or Docker Engine with Compose (Linux). Docker Desktop must be
  running before you build or connect.
- About 6 GB of disk for the image, and 8 GB of memory that Docker may use for the container.
  On a machine with less, lower `HYDRO_MEMORY_LIMIT` as described in
  [Configuration](docs/guides/configuration.md).

**1. Get the code.** Clone the repository, or download and unpack the archive. Run all later
commands from the repository's root folder.

```bash
git clone https://github.com/uihilab/HydroMCP.git
cd HydroMCP
```

**2. API keys (optional).** Most sources work without a key, including USGS, Open-Meteo,
NASA POWER, NLDI and 3DEP. 15 of the 54 sources use a key from their provider. For USGS the key
only raises the rate limit, and NWM, KNMI and Meteostat have some datatypes that work without
one. To add keys, copy [`.env.example`](.env.example) to `.env` in the same folder and fill in
the ones you have. The file links to the page where each key is issued.

**3. Build and start.**

```bash
docker compose up -d --build
```

The first build downloads and compiles the dependencies and takes several minutes. The
services are ready when `docker compose ps` lists `hydromcp` and `postgres` as `healthy`.

**4. Connect a client.** For Claude Code:

```bash
claude mcp add hydromcp -- docker exec -i hydromcp node packages/mcp-server/src/server.ts
```

Then run `/mcp` in Claude Code to confirm the connection. Setup for
[Claude Desktop](docs/guides/connecting-clients.md#claude-desktop),
[Codex](docs/guides/connecting-clients.md#codex-and-the-chatgpt-desktop-app),
[Cursor](docs/guides/connecting-clients.md#cursor) and the
[OpenAI Agents SDK](docs/guides/connecting-clients.md#openai-agents-sdk-python) is in
[Connecting a client](docs/guides/connecting-clients.md).

**5. Try it.** These requests use sources that need no key.

- *Get daily discharge for the Iowa River at Iowa City (USGS 05454500) from 2000 to 2023,
  estimate the 100-year flood and plot the series.*
- *Get the basin of Rapid Creek near Iowa City (USGS 05454000) from NLDI, a 10 m 3DEP elevation
  model over it, and the basin's mean elevation, and draw them on a map.*
- *Get daily precipitation at Iowa City for 2023 from Open-Meteo and give the monthly totals.*

**6. Stop, update or remove.**

| Task | Command |
|---|---|
| Stop the containers | `docker compose stop` |
| Start them again | `docker compose up -d` |
| Rebuild after getting a newer version of the code | `docker compose up -d --build` |
| Remove the containers and keep the database | `docker compose down` |
| Remove the containers and the database | `docker compose down -v` |

Stored results stay in `packages/mcp-server/_blobs` until they are deleted, as described in
[Removing old sessions and blobs](docs/guides/removing-old-sessions.md).

## 5. How it works

[`docker-compose.yml`](docker-compose.yml) runs two containers:

- **`hydromcp`**: the MCP server and the geo service. The geo service runs the geoprocessing ops
  (GDAL, turf, arquero), decodes gridded data (GRIB2, NetCDF, Zarr), and runs Noah-MP and the
  neural networks. The data-source catalog is reloaded into the database at every start.
- **`postgres`**: PostgreSQL 16, which stores the catalog, sessions and tool-call history in the
  `pgdata` volume.

Each client connection starts its own MCP server process inside the `hydromcp` container through
`docker exec`. The server and the geo service share a results folder, mounted from
`packages/mcp-server/_blobs` on the host.

## 6. Documentation

| Guide | Covers |
|---|---|
| [Connecting a client](docs/guides/connecting-clients.md) | Setup and tool timeouts for Claude Code, Claude Desktop, Codex, Cursor and the OpenAI Agents SDK |
| [Configuration](docs/guides/configuration.md) | Memory, PyTorch, GPU and server settings, API keys and ports |
| [Removing old sessions and blobs](docs/guides/removing-old-sessions.md) | Deleting idle sessions and their blobs (stored result files) with the `gc` script, by hand or at a set interval |
| [Development](docs/guides/development.md) | Code locations, setting up, running tests, and adding and removing analysis functions, geo ops, data sources and tools (each one file, with a page of its own) |
| [Troubleshooting](docs/guides/troubleshooting.md) | Common errors and their fixes |

## 7. Repository layout

| Path | Contents |
|---|---|
| [`packages/mcp-server`](packages/mcp-server/) | MCP server: tools, data-source catalog, retrieval, analysis, sandbox |
| [`packages/workspace-store`](packages/workspace-store/) | Storage for results and their provenance |
| [`packages/hydrolang-core`](packages/hydrolang-core/) | Pinned copy of HydroLang |
| [`containers/geo-transform`](containers/geo-transform/) | Geo service |
| [`Dockerfile`](Dockerfile), [`docker-compose.yml`](docker-compose.yml) | Image and container setup |
| [`docs/`](docs/guides/) | Guides, diagrams and screenshots |

## 8. License

HydroMCP is released under the [MIT License](LICENSE).
