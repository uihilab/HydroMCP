# What netCDF-C reads from NOAA's geo_em_CONUS.nc, the 9.6 GB geogrid of the National Water
# Model's 1 km grid, for the classic-format reader's tests (src/remote/netcdf3.mjs). The file is
# NetCDF 64-bit offset (CDF-2) and is read in place: netCDF-C by its byte-range mode, our reader
# by HTTP ranges. Run with test/generate/geo_em.sh; it writes two files to test/data, both
# committed:
#   geo_em_CONUS.head.bin        the file's first 32 KB, which hold its header
#   geo_em_CONUS.expected.json   the dimensions, attributes and variables netCDF-C lists, and
#                                the values it reads in a window over eastern Iowa
# The path carries the model's version; with a new release, change URL and run this again.
import json
import sys
import urllib.request

import netCDF4
import numpy as np

OUT = sys.argv[1] if len(sys.argv) > 1 else "/out"
URL = "https://www.nco.ncep.noaa.gov/pmb/codes/nwprod/nwm.v3.1.6/parm/domain/geo_em_CONUS.nc"
HEAD_BYTES = 32768
Y, X = (2050, 2170), (2650, 2800)          # rows and columns as stored: 120 by 150 cells
NC_TYPE = {"S1": "char", "i1": "byte", "i2": "short", "i4": "int", "f4": "float", "f8": "double"}


def plain(v):
    if isinstance(v, np.ndarray):
        return [plain(x) for x in v.tolist()]
    if isinstance(v, np.generic):
        return v.item()
    return v


head = urllib.request.urlopen(urllib.request.Request(URL, method="HEAD"))
size, modified = int(head.headers["Content-Length"]), head.headers["Last-Modified"]
first = urllib.request.urlopen(urllib.request.Request(URL, headers={"Range": f"bytes=0-{HEAD_BYTES - 1}"})).read()
assert len(first) == HEAD_BYTES, len(first)
with open(f"{OUT}/geo_em_CONUS.head.bin", "wb") as fh:
    fh.write(first)

ds = netCDF4.Dataset(URL + "#mode=bytes")
ds.set_auto_maskandscale(False)
expected = {
    "url": URL,
    "bytes": size,
    "lastModified": modified,
    "format": ds.data_model,
    "readWith": f"netCDF4-python {netCDF4.__version__}, netCDF-C {netCDF4.__netcdf4libversion__}",
    "dimensions": [{"name": n, "size": len(d), "record": d.isunlimited()} for n, d in ds.dimensions.items()],
    "attributes": {n: plain(ds.getncattr(n)) for n in ds.ncattrs()},
    "variables": [
        {"name": n, "type": NC_TYPE[v.dtype.str[1:]], "dimensions": list(v.dimensions), "shape": list(v.shape),
         "attributes": {a: plain(v.getncattr(a)) for a in v.ncattrs()}}
        for n, v in ds.variables.items()
    ],
    "window": {"rows": list(Y), "columns": list(X)},
    "windows": [],
    "cells": [],
}


def window(name, lead):
    v = ds.variables[name]
    a = np.asarray(v[tuple(lead) + (slice(*Y), slice(*X))])
    entry = {
        "variable": name, "lead": list(lead), "shape": list(a.shape),
        "min": float(a.min()), "max": float(a.max()), "sum": float(a.astype("f8").sum()),
        "corner": plain(a[:3, :4]),                     # the first three rows of the first four columns
        "last": float(a[-1, -1]),
    }
    values, counts = np.unique(a, return_counts=True)
    if len(values) <= 40:
        entry["counts"] = {str(plain(k)): int(c) for k, c in zip(values, counts)}
    expected["windows"].append(entry)
    print(name, lead, entry["min"], entry["max"], entry["sum"], flush=True)


for name, lead in (
    ("LU_INDEX", (0,)), ("HGT_M", (0,)), ("XLAT_M", (0,)), ("XLONG_M", (0,)), ("SOILTEMP", (0,)),
    ("LANDMASK", (0,)), ("SCT_DOM", (0,)), ("GREENFRAC", (0, 6)), ("LAI12M", (0, 6)), ("LANDUSEF", (0, 2)),
    ("XLAT_U", (0,)),
):
    window(name, lead)

# Single cells at the ends of the file: the first cell of the first variable and the corners of
# the last one, which starts past 9 GB.
names = list(ds.variables)
for name in (names[0], "XLAT_M", names[-1]):
    v = ds.variables[name]
    if v.dtype.kind == "S":
        continue
    for index in ([0] * v.ndim, [0] + [s - 1 for s in v.shape[1:]]):
        expected["cells"].append({"variable": name, "index": index, "value": float(v[tuple(index)])})

with open(f"{OUT}/geo_em_CONUS.expected.json", "w") as fh:
    json.dump(expected, fh, indent=1)
print("wrote geo_em_CONUS.head.bin and geo_em_CONUS.expected.json;", len(expected["variables"]), "variables,", size, "bytes")
