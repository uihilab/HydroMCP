# Generates the gridded-file fixtures for the op tests and the geo spec suite:
# the same small storm in NetCDF4, NetCDF3, Zarr v2 and GRIB2, written by each format's own
# reference library (netCDF-C, zarr-python, ecCodes) so the files are not our own reading of
# the formats. Run with test/generate/run.sh; the files land in test/data and are committed.
#
# The storm: 6 columns by 4 rows of 0.5 degree cells over lon -93..-90, lat 40..42, and three
# hourly steps from 2024-06-01T00:00Z. With t the step, r the row counted from the north and c
# the column counted from the west:
#   precip (mm) = 100 t + 10 r + c      missing at t=1, r=1, c=2
#   temp   (K)  = 280 + t + 0.5 r + 0.25 c
# test/grid-fixtures.mjs holds the same numbers for the tests.
import sys
import numpy as np

OUT = sys.argv[1] if len(sys.argv) > 1 else "/out"
NT, NR, NC = 3, 4, 6
LON = -92.75 + 0.5 * np.arange(NC)           # cell centres, west to east
LAT = 41.75 - 0.5 * np.arange(NR)            # cell centres, north to south
MISSING = (1, 1, 2)
FILL = -9999.0

t, r, c = np.meshgrid(np.arange(NT), np.arange(NR), np.arange(NC), indexing="ij")
PRECIP = (100 * t + 10 * r + c).astype("f4")
TEMP = (280 + t + 0.5 * r + 0.25 * c).astype("f4")


def netcdf(name, fmt, north_first):
    """CF NetCDF. `north_first` False stores latitude ascending, as most CF files do."""
    import netCDF4
    rows = slice(None) if north_first else slice(None, None, -1)
    ds = netCDF4.Dataset(f"{OUT}/{name}", "w", format=fmt)
    ds.Conventions = "CF-1.8"
    # NetCDF3 with time as the record (unlimited) dimension, as model output has it.
    ds.createDimension("time", None if fmt.startswith("NETCDF3") else NT)
    ds.createDimension("lat", NR)
    ds.createDimension("lon", NC)
    tv = ds.createVariable("time", "f8", ("time",))
    tv.units = "hours since 2024-06-01 00:00:00"
    tv.calendar = "standard"
    tv.standard_name = "time"
    tv[:] = np.arange(NT)
    la = ds.createVariable("lat", "f8", ("lat",))
    la.units = "degrees_north"
    la.standard_name = "latitude"
    la[:] = LAT[rows]
    lo = ds.createVariable("lon", "f8", ("lon",))
    lo.units = "degrees_east"
    lo.standard_name = "longitude"
    lo[:] = LON
    p = ds.createVariable("precip", "f4", ("time", "lat", "lon"), fill_value=FILL)
    p.units = "mm"
    p.long_name = "hourly precipitation"
    data = PRECIP.copy()
    data[MISSING] = FILL
    p.set_auto_mask(False)
    p[:] = data[:, rows, :]
    tm = ds.createVariable("temp", "f4", ("time", "lat", "lon"), fill_value=FILL)
    tm.units = "K"
    tm.long_name = "air temperature"
    tm[:] = TEMP[:, rows, :]
    ds.close()
    print("wrote", name)


def zarr_zip(name):
    """Zarr v2 in a zip, the xarray layout: latitude north first, zlib chunks that split time."""
    import zarr
    import numcodecs
    import zipfile
    store = zarr.MemoryStore()      # a ZipStore would write each .zattrs once per attribute
    root = zarr.group(store=store)
    root.attrs["Conventions"] = "CF-1.8"

    def arr(key, data, dims, attrs, **kw):
        a = root.create_dataset(key, data=data, **kw)
        a.attrs["_ARRAY_DIMENSIONS"] = dims
        for k, v in attrs.items():
            a.attrs[k] = v

    # Coordinates as xarray writes them: integer time with no fill value, NaN-filled lat and lon.
    arr("time", np.arange(NT, dtype="i8"), ["time"],
        {"units": "hours since 2024-06-01 00:00:00", "calendar": "standard", "standard_name": "time"},
        compressor=None, fill_value=None)
    arr("lat", LAT.astype("f8"), ["lat"], {"units": "degrees_north", "standard_name": "latitude"},
        compressor=None, fill_value=np.nan)
    arr("lon", LON.astype("f8"), ["lon"], {"units": "degrees_east", "standard_name": "longitude"},
        compressor=None, fill_value=np.nan)
    data = PRECIP.copy()
    data[MISSING] = np.nan
    codec = numcodecs.Zlib(level=1)
    arr("precip", data, ["time", "lat", "lon"], {"units": "mm", "long_name": "hourly precipitation"},
        chunks=(1, NR, NC), compressor=codec, fill_value=np.nan)
    arr("temp", TEMP, ["time", "lat", "lon"], {"units": "K", "long_name": "air temperature"},
        chunks=(1, NR, NC), compressor=codec, fill_value=np.nan)
    zarr.consolidate_metadata(store)
    with zipfile.ZipFile(f"{OUT}/{name}", "w", zipfile.ZIP_STORED) as z:
        for key in sorted(store.keys()):
            z.writestr(zipfile.ZipInfo(key, (2024, 6, 1, 0, 0, 0)), bytes(store[key]))
    print("wrote", name)


def grib2(name):
    """GRIB2 on a regular lon/lat grid (template 3.0), longitudes 0 to 360 as GRIB stores them:
    one message per variable and forecast hour, the missing cell in a bitmap."""
    import eccodes
    with open(f"{OUT}/{name}", "wb") as f:
        for var, cat, num, values in (("precip", 1, 8, PRECIP), ("temp", 0, 0, TEMP)):
            for step in range(NT):
                h = eccodes.codes_grib_new_from_samples("regular_ll_sfc_grib2")
                for key, value in (
                    ("Ni", NC), ("Nj", NR),
                    ("latitudeOfFirstGridPointInDegrees", float(LAT[0])),
                    ("longitudeOfFirstGridPointInDegrees", float(LON[0]) + 360),
                    ("latitudeOfLastGridPointInDegrees", float(LAT[-1])),
                    ("longitudeOfLastGridPointInDegrees", float(LON[-1]) + 360),
                    ("iDirectionIncrementInDegrees", 0.5), ("jDirectionIncrementInDegrees", 0.5),
                    ("jScansPositively", 0), ("iScansNegatively", 0),
                    ("discipline", 0), ("parameterCategory", cat), ("parameterNumber", num),
                    ("dataDate", 20240601), ("dataTime", 0),
                    ("indicatorOfUnitOfTimeRange", 1), ("forecastTime", step),
                    ("typeOfFirstFixedSurface", 1),
                    ("bitsPerValue", 16), ("decimalScaleFactor", 2),
                ):
                    eccodes.codes_set(h, key, value)
                field = values[step].astype("f8").ravel()
                if var == "precip" and step == MISSING[0]:
                    eccodes.codes_set(h, "bitmapPresent", 1)
                    eccodes.codes_set(h, "missingValue", FILL)
                    field[MISSING[1] * NC + MISSING[2]] = FILL
                eccodes.codes_set_values(h, field)
                eccodes.codes_write(h, f)
                eccodes.codes_release(h)
    print("wrote", name)


def lambert(name):
    """A small GRIB2 on HRRR's Lambert conformal projection (template 3.30): 8 by 6 cells of 3 km
    near Iowa City, rows south to north as HRRR stores them, cell k (in that order) = 1000 + k.
    ecCodes' own latitude and longitude of every cell go beside it as JSON, so a test can ask for
    the value at each cell's centre without our code having placed the cells."""
    import json
    import eccodes
    nx, ny = 8, 6
    h = eccodes.codes_grib_new_from_samples("GRIB2")
    for key, value in (
        ("gridDefinitionTemplateNumber", 30),
        ("shapeOfTheEarth", 6), ("Nx", nx), ("Ny", ny),
        ("latitudeOfFirstGridPointInDegrees", 41.5), ("longitudeOfFirstGridPointInDegrees", 268.4),
        ("LaDInDegrees", 38.5), ("LoVInDegrees", 262.5),
        ("Latin1InDegrees", 38.5), ("Latin2InDegrees", 38.5),
        ("DxInMetres", 3000), ("DyInMetres", 3000),
        ("iScansNegatively", 0), ("jScansPositively", 1),
        ("discipline", 0), ("parameterCategory", 0), ("parameterNumber", 0),
        ("dataDate", 20240601), ("dataTime", 0), ("typeOfFirstFixedSurface", 103),
        ("scaledValueOfFirstFixedSurface", 2), ("bitsPerValue", 16), ("decimalScaleFactor", 0),
    ):
        eccodes.codes_set(h, key, value)
    eccodes.codes_set_values(h, (1000 + np.arange(nx * ny)).astype("f8"))
    with open(f"{OUT}/{name}", "wb") as f:
        eccodes.codes_write(h, f)
    cells = [
        {"lat": round(float(la), 6), "lon": round(float(lo) - 360 if lo > 180 else float(lo), 6), "value": float(v)}
        for la, lo, v in zip(eccodes.codes_get_array(h, "latitudes"), eccodes.codes_get_array(h, "longitudes"), eccodes.codes_get_values(h))
    ]
    eccodes.codes_release(h)
    with open(f"{OUT}/{name}.json", "w") as f:
        json.dump({"nx": nx, "ny": ny, "cells": cells}, f, indent=1)
    print("wrote", name)


def accum(name):
    """APCP as HRRR writes it (template 4.8, accumulations): the hourly totals at forecast hours 1
    and 2, and the run total 0-2 hours beside the second, on the storm's grid. Every cell of the
    1-hour totals holds 1 and 2 mm and of the run total 3 mm, so the hourly ones sum to it."""
    import eccodes
    with open(f"{OUT}/{name}", "wb") as f:
        for step_range, value in (("0-1", 1.0), ("1-2", 2.0), ("0-2", 3.0)):
            h = eccodes.codes_grib_new_from_samples("regular_ll_sfc_grib2")
            for key, v in (
                ("Ni", NC), ("Nj", NR),
                ("latitudeOfFirstGridPointInDegrees", float(LAT[0])),
                ("longitudeOfFirstGridPointInDegrees", float(LON[0]) + 360),
                ("latitudeOfLastGridPointInDegrees", float(LAT[-1])),
                ("longitudeOfLastGridPointInDegrees", float(LON[-1]) + 360),
                ("iDirectionIncrementInDegrees", 0.5), ("jDirectionIncrementInDegrees", 0.5),
                ("jScansPositively", 0), ("iScansNegatively", 0),
                ("discipline", 0), ("parameterCategory", 1), ("parameterNumber", 8),
                ("dataDate", 20240601), ("dataTime", 0),
                ("productDefinitionTemplateNumber", 8), ("typeOfStatisticalProcessing", 1),
                ("indicatorOfUnitOfTimeRange", 1), ("stepRange", step_range),
                ("typeOfFirstFixedSurface", 1), ("bitsPerValue", 16), ("decimalScaleFactor", 0),
            ):
                eccodes.codes_set(h, key, v)
            eccodes.codes_set_values(h, np.full(NR * NC, value, "f8"))
            eccodes.codes_write(h, f)
            eccodes.codes_release(h)
    print("wrote", name)


# Two variables on two time axes, on the storm's grid:
#   precip (mm)     on `time`:  8 hourly steps from 2024-06-01T00:00Z, 100 t + 10 r + c
#   soil   (kg m-2) on `time3`: 4 three-hourly steps from the same hour, 1000 k + 10 r + c
CLOCK_NT, CLOCK_NK = 8, 4
t8, r8, c8 = np.meshgrid(np.arange(CLOCK_NT), np.arange(NR), np.arange(NC), indexing="ij")
k4, r4, c4 = np.meshgrid(np.arange(CLOCK_NK), np.arange(NR), np.arange(NC), indexing="ij")
CLOCK_PRECIP = (100 * t8 + 10 * r8 + c8).astype("f4")
CLOCK_SOIL = (1000 * k4 + 10 * r4 + c4).astype("f4")
CLOCK_VARS = (
    ("precip", "time", CLOCK_PRECIP, "mm", "hourly precipitation"),
    ("soil", "time3", CLOCK_SOIL, "kg m-2", "soil moisture"),
)
CLOCK_AXES = (("time", np.arange(CLOCK_NT)), ("time3", 3 * np.arange(CLOCK_NK)))
TIME_ATTRS = {"units": "hours since 2024-06-01 00:00:00", "calendar": "standard", "standard_name": "time"}


def clocks_netcdf(name):
    import netCDF4
    ds = netCDF4.Dataset(f"{OUT}/{name}", "w", format="NETCDF4")
    ds.Conventions = "CF-1.8"
    for dim, hours in CLOCK_AXES:
        ds.createDimension(dim, len(hours))
        v = ds.createVariable(dim, "f8", (dim,))
        v.setncatts(TIME_ATTRS)
        v[:] = hours
    ds.createDimension("lat", NR)
    ds.createDimension("lon", NC)
    la = ds.createVariable("lat", "f8", ("lat",))
    la.units = "degrees_north"
    la.standard_name = "latitude"
    la[:] = LAT
    lo = ds.createVariable("lon", "f8", ("lon",))
    lo.units = "degrees_east"
    lo.standard_name = "longitude"
    lo[:] = LON
    for var, dim, data, units, long_name in CLOCK_VARS:
        v = ds.createVariable(var, "f4", (dim, "lat", "lon"), fill_value=FILL)
        v.units = units
        v.long_name = long_name
        v[:] = data
    ds.close()
    print("wrote", name)


def zip_store(store, name):
    """A Zarr store's keys as a zip with nothing compressed, in key order, with one date."""
    import zipfile
    with zipfile.ZipFile(f"{OUT}/{name}", "w", zipfile.ZIP_STORED) as z:
        for key in sorted(store.keys()):
            z.writestr(zipfile.ZipInfo(key, (2024, 6, 1, 0, 0, 0)), bytes(store[key]))
    print("wrote", name)


def zarr_group():
    """A Zarr v2 group in memory, and a writer of arrays in the xarray layout."""
    import zarr
    store = zarr.MemoryStore()
    root = zarr.group(store=store)
    root.attrs["Conventions"] = "CF-1.8"

    def arr(key, data, dims, attrs, **kw):
        a = root.create_dataset(key, data=data, **kw)
        a.attrs["_ARRAY_DIMENSIONS"] = dims
        for k, v in attrs.items():
            a.attrs[k] = v

    return store, arr


def clocks_zarr(name):
    import zarr
    import numcodecs
    store, arr = zarr_group()
    # Float time axes: SciWrid loops on a Zarr store whose time axis is an integer.
    for dim, hours in CLOCK_AXES:
        arr(dim, hours.astype("f8"), [dim], TIME_ATTRS, compressor=None, fill_value=np.nan)
    arr("lat", LAT.astype("f8"), ["lat"], {"units": "degrees_north", "standard_name": "latitude"}, compressor=None, fill_value=np.nan)
    arr("lon", LON.astype("f8"), ["lon"], {"units": "degrees_east", "standard_name": "longitude"}, compressor=None, fill_value=np.nan)
    for var, dim, data, units, long_name in CLOCK_VARS:
        arr(var, data, [dim, "lat", "lon"], {"units": units, "long_name": long_name},
            chunks=(1, NR, NC), compressor=numcodecs.Zlib(level=1), fill_value=np.nan)
    zarr.consolidate_metadata(store)
    zip_store(store, name)


# A grid on projected coordinates: the Lambert conformal grid of
# lambert.grib2 (8 by 6 cells of 3 km near Iowa City, HRRR's projection on its sphere) as CF
# NetCDF and Zarr, as the National Water Model and Daymet store theirs: 1-D x and y in metres and
# a grid_mapping variable, no latitude or longitude arrays. Two hourly steps; with k the cell
# counted from the south-west, west to east then north, as in lambert.grib2.json:
#   temp (K) = 1000 + k + 100 t
# pyproj places the first cell, and every cell's centre is checked here against the latitude and
# longitude ecCodes gives it in lambert.grib2.json, so a test can use those.
LCC = {"nx": 8, "ny": 6, "cell": 3000.0, "nt": 2, "lat0": 38.5, "lon0": 262.5, "radius": 6371229.0, "first": (41.5, 268.4)}


def lcc_grid():
    import json
    import pyproj
    g = LCC
    crs = pyproj.CRS.from_proj4(f"+proj=lcc +lat_1={g['lat0']} +lat_2={g['lat0']} +lat_0={g['lat0']} +lon_0={g['lon0']} +R={g['radius']} +units=m +no_defs")
    to_xy = pyproj.Transformer.from_crs(pyproj.CRS.from_proj4(f"+proj=longlat +R={g['radius']} +no_defs"), crs, always_xy=True)
    x0, y0 = to_xy.transform(g["first"][1], g["first"][0])
    x = x0 + g["cell"] * np.arange(g["nx"])
    y = y0 + g["cell"] * np.arange(g["ny"])            # south to north
    with open(f"{OUT}/lambert.grib2.json") as f:
        cells = json.load(f)["cells"]
    xx, yy = np.meshgrid(x, y)
    lon, lat = to_xy.transform(xx.ravel(), yy.ravel(), direction="INVERSE")
    for k, cell in enumerate(cells):
        assert abs(lat[k] - cell["lat"]) < 1e-5 and abs(lon[k] - cell["lon"]) < 1e-5, (k, lat[k], lon[k], cell)
    k = np.arange(g["nx"] * g["ny"]).reshape(g["ny"], g["nx"])
    data = np.stack([1000 + k + 100 * t for t in range(g["nt"])]).astype("f4")
    mapping = {
        "grid_mapping_name": "lambert_conformal_conic", "standard_parallel": [g["lat0"], g["lat0"]],
        "longitude_of_central_meridian": g["lon0"], "latitude_of_projection_origin": g["lat0"],
        "false_easting": 0.0, "false_northing": 0.0, "earth_radius": g["radius"],
        "crs_wkt": crs.to_wkt(), "spatial_ref": crs.to_wkt(),
    }
    return x, y, data, mapping


def lcc_netcdf(name):
    """y ascending, south first, as the National Water Model stores it."""
    import netCDF4
    x, y, data, mapping = lcc_grid()
    ds = netCDF4.Dataset(f"{OUT}/{name}", "w", format="NETCDF4")
    ds.Conventions = "CF-1.8"
    ds.createDimension("time", LCC["nt"])
    ds.createDimension("y", len(y))
    ds.createDimension("x", len(x))
    tv = ds.createVariable("time", "f8", ("time",))
    tv.setncatts(TIME_ATTRS)
    tv[:] = np.arange(LCC["nt"])
    for dim, values, std in (("y", y, "projection_y_coordinate"), ("x", x, "projection_x_coordinate")):
        v = ds.createVariable(dim, "f8", (dim,))
        v.units = "m"
        v.standard_name = std
        v[:] = values
    crs = ds.createVariable("crs", "i4")
    crs.setncatts(mapping)
    v = ds.createVariable("temp", "f4", ("time", "y", "x"), fill_value=FILL)
    v.units = "K"
    v.long_name = "air temperature"
    v.grid_mapping = "crs"
    v[:] = data
    ds.close()
    print("wrote", name)


def lcc_zarr(name):
    """y descending, north first, as HRRR's Zarr archive stores it."""
    import zarr
    import numcodecs
    x, y, data, mapping = lcc_grid()
    store, arr = zarr_group()
    arr("time", np.arange(LCC["nt"], dtype="f8"), ["time"], TIME_ATTRS, compressor=None, fill_value=np.nan)
    arr("y", y[::-1].copy(), ["y"], {"units": "m", "standard_name": "projection_y_coordinate"}, compressor=None, fill_value=np.nan)
    arr("x", x, ["x"], {"units": "m", "standard_name": "projection_x_coordinate"}, compressor=None, fill_value=np.nan)
    arr("crs", np.array(0, dtype="i4"), [], mapping, compressor=None, fill_value=None)
    arr("temp", data[:, ::-1, :].copy(), ["time", "y", "x"], {"units": "K", "long_name": "air temperature", "grid_mapping": "crs"},
        chunks=(1, len(y), len(x)), compressor=numcodecs.Zlib(level=1), fill_value=np.nan)
    zarr.consolidate_metadata(store)
    zip_store(store, name)


def stations(name):
    """A table in a NetCDF file, flow(time, station): no grid in it, which the gridded-file ops
    must say and not guess one."""
    import netCDF4
    ds = netCDF4.Dataset(f"{OUT}/{name}", "w", format="NETCDF4")
    ds.createDimension("time", NT)
    ds.createDimension("station", 4)
    tv = ds.createVariable("time", "f8", ("time",))
    tv.setncatts(TIME_ATTRS)
    tv[:] = np.arange(NT)
    v = ds.createVariable("flow", "f4", ("time", "station"))
    v.units = "m3 s-1"
    v[:] = np.arange(NT * 4).reshape(NT, 4)
    ds.close()
    print("wrote", name)


def curvilinear(name):
    """A model's native grid as WRF writes it: T2(Time, south_north, west_east), with each cell's
    latitude and longitude in XLAT and XLONG, which WRF writes on the time dimension as well, and
    no coordinate for the rows and columns. QV(Time, bottom_top, south_north, west_east) is on
    two levels: T2's value plus 100 for each level up. Its times are text, in Times, as WRF
    writes them ("2024-06-01_00:00:00"): there is no time coordinate of numbers.
    The gridded-file ops read it by its cell centres. It has no time coordinate,
    as a WRF file has none GDAL reads, so its steps are picked by number."""
    import netCDF4
    ds = netCDF4.Dataset(f"{OUT}/{name}", "w", format="NETCDF4")
    ds.createDimension("Time", NT)
    ds.createDimension("DateStrLen", 19)
    stamps = ds.createVariable("Times", "S1", ("Time", "DateStrLen"))
    stamps[:] = np.array([list(f"2024-06-01_0{h}:00:00") for h in range(NT)], dtype="S1")
    ds.createDimension("bottom_top", 2)
    ds.createDimension("south_north", NR)
    ds.createDimension("west_east", NC)
    lon2, lat2 = np.meshgrid(LON, LAT[::-1])
    for var, values, units in (("XLAT", lat2 + 0.01 * lon2, "degree_north"), ("XLONG", lon2 + 0.01 * lat2, "degree_east")):
        v = ds.createVariable(var, "f4", ("Time", "south_north", "west_east"))
        v.units = units
        v[:] = np.broadcast_to(values, (NT, NR, NC))
    t2 = ds.createVariable("T2", "f4", ("Time", "south_north", "west_east"))
    t2.units = "K"
    t2.coordinates = "XLONG XLAT XTIME"
    t2[:] = TEMP[:, ::-1, :]
    qv = ds.createVariable("QV", "f4", ("Time", "bottom_top", "south_north", "west_east"))
    qv.units = "1"
    qv.coordinates = "XLONG XLAT XTIME"
    qv[:] = TEMP[:, None, ::-1, :] + 100 * np.arange(2)[None, :, None, None]
    ds.close()
    print("wrote", name)


# A curvilinear grid turned 25 degrees from north, its columns stretched (rotated.nc,
# rotated.zarr.zip): 12 rows by 16 columns, two hourly steps. Row j and column i are counted as
# stored, from the grid's own south-west corner; cell (j, i) at step t holds 10000 t + 100 j + i,
# so a value names the cell it came from. test/grid-fixtures.mjs has the same formulas.
ROT = dict(nt=2, ny=12, nx=16, lat0=40.0, lon0=-93.0, turn=25.0)


def rotated_grid():
    j, i = np.meshgrid(np.arange(ROT["ny"]), np.arange(ROT["nx"]), indexing="ij")
    a = np.deg2rad(ROT["turn"])
    u = 0.1 * i * (1 + 0.01 * i)              # along the columns, degrees, stretching eastward
    v = 0.08 * j                              # along the rows
    lat = ROT["lat0"] + u * np.sin(a) + v * np.cos(a)
    lon = ROT["lon0"] + u * np.cos(a) - v * np.sin(a)
    t = np.arange(ROT["nt"])[:, None, None]
    return lat.astype("f8"), lon.astype("f8"), (10000 * t + 100 * j + i).astype("f4")


def rotated_netcdf(name):
    """Dimensions with names that say nothing (nj, ni), and the cells' places named by the
    variable's coordinates attribute, as CF has it."""
    import netCDF4
    lat, lon, data = rotated_grid()
    ds = netCDF4.Dataset(f"{OUT}/{name}", "w", format="NETCDF4")
    ds.Conventions = "CF-1.8"
    ds.createDimension("time", ROT["nt"])
    ds.createDimension("nj", ROT["ny"])
    ds.createDimension("ni", ROT["nx"])
    tv = ds.createVariable("time", "f8", ("time",))
    tv.units = "hours since 2024-06-01 00:00:00"
    tv.calendar = "standard"
    tv.standard_name = "time"
    tv[:] = np.arange(ROT["nt"])
    for var, values, units, std in (("lat", lat, "degrees_north", "latitude"), ("lon", lon, "degrees_east", "longitude")):
        v = ds.createVariable(var, "f8", ("nj", "ni"))
        v.units = units
        v.standard_name = std
        v[:] = values
    tas = ds.createVariable("tas", "f4", ("time", "nj", "ni"), zlib=True)
    tas.units = "K"
    tas.long_name = "air temperature"
    tas.coordinates = "lon lat"
    tas[:] = data
    ds.close()
    print("wrote", name)


def rotated_zarr(name):
    import zarr
    import numcodecs
    lat, lon, data = rotated_grid()
    store, arr = zarr_group()
    arr("time", np.arange(ROT["nt"], dtype="f8"), ["time"], TIME_ATTRS, compressor=None, fill_value=np.nan)
    arr("lat", lat, ["nj", "ni"], {"units": "degrees_north", "standard_name": "latitude"}, compressor=None, fill_value=np.nan)
    arr("lon", lon, ["nj", "ni"], {"units": "degrees_east", "standard_name": "longitude"}, compressor=None, fill_value=np.nan)
    arr("tas", data, ["time", "nj", "ni"], {"units": "K", "long_name": "air temperature", "coordinates": "lon lat"},
        chunks=(1, ROT["ny"], ROT["nx"]), compressor=numcodecs.Zlib(level=1), fill_value=np.nan)
    zarr.consolidate_metadata(store)
    zip_store(store, name)


# A grid over the North Pole (polar.nc): 21 by 21 cells of 100 km on a plane touching the globe
# at the pole, cell (10, 10) on the pole itself, so the grid holds every longitude and crosses
# the date line. Cell (j, i) holds 100 j + i. A block of cells, rows 2 to 4 and columns 14 to 17,
# has no latitude or longitude, as a model that masks its land writes them.
POLAR = dict(n=21, cell=100.0, hole=(slice(2, 5), slice(14, 18)))


def polar(name):
    import netCDF4
    n = POLAR["n"]
    j, i = np.meshgrid(np.arange(n), np.arange(n), indexing="ij")
    x, y = (i - n // 2) * POLAR["cell"], (j - n // 2) * POLAR["cell"]
    lat = np.ma.masked_all((n, n), dtype="f8")
    lon = np.ma.masked_all((n, n), dtype="f8")
    lat[:] = 90 - np.degrees(np.hypot(x, y) / 6371.0088)
    lon[:] = np.degrees(np.arctan2(y, x))
    lat[POLAR["hole"]] = np.ma.masked
    lon[POLAR["hole"]] = np.ma.masked
    ds = netCDF4.Dataset(f"{OUT}/{name}", "w", format="NETCDF4")
    ds.Conventions = "CF-1.8"
    ds.createDimension("nj", n)
    ds.createDimension("ni", n)
    for var, values, units, std in (("lat", lat, "degrees_north", "latitude"), ("lon", lon, "degrees_east", "longitude")):
        v = ds.createVariable(var, "f8", ("nj", "ni"), fill_value=9.969209968386869e36)
        v.units = units
        v.standard_name = std
        v[:] = values
    ice = ds.createVariable("ice", "f4", ("nj", "ni"))
    ice.units = "1"
    ice.long_name = "sea ice concentration"
    ice.coordinates = "lon lat"
    ice[:] = (100 * j + i).astype("f4")
    ds.close()
    print("wrote", name)


def bare(name):
    """A grid with nothing to place it by: T(y, x), no coordinate for y or x and no latitude or
    longitude arrays. The gridded-file ops list it and refuse to read it by place."""
    import netCDF4
    ds = netCDF4.Dataset(f"{OUT}/{name}", "w", format="NETCDF4")
    ds.createDimension("y", NR)
    ds.createDimension("x", NC)
    v = ds.createVariable("T", "f4", ("y", "x"))
    v.units = "K"
    v[:] = TEMP[0]
    ds.close()
    print("wrote", name)


# A small geogrid in NetCDF's 64-bit offset format (CDF-2), laid out as WPS writes geo_em files:
# every gridded field on the record dimension Time, text times, a field on a staggered column
# dimension and one on months, and the grid given by global attributes alone (a Lambert conformal
# grid of 1 km cells on WRF's sphere, its centre away from the projection's origin). Two records,
# so the record variables are interleaved, and three fixed variables of other types. XLAT_M and
# XLONG_M hold each cell centre's latitude and longitude from pyproj. In the other fields, with t
# the record, m the month, j the row and i the column as stored, a value names its cell.
# test/grid-fixtures.mjs has the same numbers (GEOGRID).
GEO = dict(nt=2, nm=3, ny=5, nx=7, dx=1000.0, truelat1=30.0, truelat2=60.0, lat0=40.0, lon0=-97.0,
           cen_lat=41.6, cen_lon=-91.5, radius=6370000.0)


def geogrid_places():
    """Latitude and longitude of the cell centres, and of the grid's corners as WPS lists them:
    the south-west, north-west, north-east and south-east corner on the mass grid, then on the
    grid staggered in x, in y, and in both."""
    from pyproj import Proj
    g = GEO
    p = Proj(proj="lcc", lat_1=g["truelat1"], lat_2=g["truelat2"], lat_0=g["lat0"], lon_0=g["lon0"], R=g["radius"])
    xc, yc = p(g["cen_lon"], g["cen_lat"])
    x = xc + (np.arange(g["nx"]) - (g["nx"] - 1) / 2) * g["dx"]
    y = yc + (np.arange(g["ny"]) - (g["ny"] - 1) / 2) * g["dx"]
    lon, lat = p(*np.meshgrid(x, y), inverse=True)
    corner_lats, corner_lons = [], []
    for sx, sy in ((0, 0), (0.5, 0), (0, 0.5), (0.5, 0.5)):
        w, e = x[0] - sx * g["dx"], x[-1] + sx * g["dx"]
        s, n = y[0] - sy * g["dx"], y[-1] + sy * g["dx"]
        for cx, cy in ((w, s), (w, n), (e, n), (e, s)):
            lo, la = p(cx, cy, inverse=True)
            corner_lats.append(la)
            corner_lons.append(lo)
    return lat, lon, corner_lats, corner_lons


def geogrid(name):
    """The file the classic-format reader (src/remote/netcdf3.mjs) is tested on."""
    import netCDF4
    nt, nm, ny, nx = GEO["nt"], GEO["nm"], GEO["ny"], GEO["nx"]
    lat2, lon2, corner_lats, corner_lons = geogrid_places()
    ds = netCDF4.Dataset(f"{OUT}/{name}", "w", format="NETCDF3_64BIT_OFFSET")
    ds.TITLE = "OUTPUT FROM GEOGRID (fixture)"
    ds.DX = np.float32(GEO["dx"])
    ds.DY = np.float32(GEO["dx"])
    ds.CEN_LAT = np.float32(GEO["cen_lat"])
    ds.CEN_LON = np.float32(GEO["cen_lon"])
    ds.TRUELAT1 = np.float32(GEO["truelat1"])
    ds.TRUELAT2 = np.float32(GEO["truelat2"])
    ds.MOAD_CEN_LAT = np.float32(GEO["lat0"])
    ds.STAND_LON = np.float32(GEO["lon0"])
    ds.corner_lats = np.array(corner_lats, dtype="f4")
    ds.corner_lons = np.array(corner_lons, dtype="f4")
    ds.MAP_PROJ = np.int32(1)
    ds.MMINLU = "USGS"
    ds.NUM_LAND_CAT = np.int32(24)
    ds.createDimension("Time", None)
    ds.createDimension("DateStrLen", 19)
    ds.createDimension("month", nm)
    ds.createDimension("south_north", ny)
    ds.createDimension("west_east", nx)
    ds.createDimension("west_east_stag", nx + 1)
    t, m, j, i = np.meshgrid(np.arange(nt), np.arange(nm), np.arange(ny), np.arange(nx), indexing="ij")
    cell = 100 * j[:, 0] + i[:, 0]                      # (t, j, i)
    stamps = ds.createVariable("Times", "S1", ("Time", "DateStrLen"))
    lat = ds.createVariable("XLAT_M", "f4", ("Time", "south_north", "west_east"))
    lat.units = "degrees latitude"
    lat.description = "Latitude on mass grid"
    lat.FieldType = np.int32(104)
    lat.MemoryOrder = "XY "
    lon = ds.createVariable("XLONG_M", "f4", ("Time", "south_north", "west_east"))
    lon.units = "degrees longitude"
    lu = ds.createVariable("LU_INDEX", "f4", ("Time", "south_north", "west_east"))
    lu.units = "category"
    lu.description = "Dominant category"
    green = ds.createVariable("GREENFRAC", "f4", ("Time", "month", "south_north", "west_east"))
    green.units = "fraction"
    green.description = "Monthly green fraction"
    soil = ds.createVariable("SOILCAT", "i4", ("Time", "south_north", "west_east"))
    js, is_ = np.meshgrid(np.arange(ny), np.arange(nx + 1), indexing="ij")
    stag = ds.createVariable("XLAT_U", "f4", ("Time", "south_north", "west_east_stag"))
    slope = ds.createVariable("SLOPECAT", "i2", ("south_north", "west_east"))
    mask = ds.createVariable("MASK", "i1", ("south_north", "west_east"))
    hgt = ds.createVariable("HGT", "f8", ("south_north", "west_east"))
    hgt.units = "m"
    slope[:] = cell[0]
    flags = (j[0, 0] + i[0, 0]) % 2
    flags[0, 0] = -1
    mask[:] = flags
    hgt[:] = 100 + 0.125 * cell[0]
    stamps[:] = np.array([list(f"2000-01-0{d + 1}_00:00:00") for d in range(nt)], dtype="S1")
    lat[:] = np.broadcast_to(lat2, (nt, ny, nx))
    lon[:] = np.broadcast_to(lon2, (nt, ny, nx))
    lu[:] = 10000 * t[:, 0] + cell
    green[:] = 10000 * t + 1000 * m + 100 * j + i
    soil[:] = -(10000 * t[:, 0] + cell)
    stag[:] = np.broadcast_to(0.5 * (100 * js + is_), (nt, ny, nx + 1))
    ds.close()
    print("wrote", name)


# With names after the output directory, only those files are written.
ONLY = set(sys.argv[2:])
for file, write in (
    ("storm.nc", lambda n: netcdf(n, "NETCDF4", north_first=False)),
    ("storm-classic.nc", lambda n: netcdf(n, "NETCDF3_CLASSIC", north_first=True)),
    # The same storm in NetCDF's 64-bit offset format, for the reader of that format.
    ("storm-64bit.nc", lambda n: netcdf(n, "NETCDF3_64BIT_OFFSET", north_first=True)),
    ("storm.zarr.zip", zarr_zip),
    ("storm.grib2", grib2),
    ("lambert.grib2", lambert),
    ("accum.grib2", accum),
    ("clocks.nc", clocks_netcdf),
    ("clocks.zarr.zip", clocks_zarr),
    ("lcc.nc", lcc_netcdf),
    ("lcc.zarr.zip", lcc_zarr),
    ("stations.nc", stations),
    ("curvilinear.nc", curvilinear),
    ("rotated.nc", rotated_netcdf),
    ("rotated.zarr.zip", rotated_zarr),
    ("bare.nc", bare),
    ("polar.nc", polar),
    ("geogrid.nc", geogrid),
):
    if not ONLY or file in ONLY:
        write(file)
