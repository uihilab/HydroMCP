# What NCAR's HRLDAS/Noah-MP reads and writes for its own single-point case, for the tests of
# model.noahmp (src/model/noahmp.mjs). Run by test/generate/noahmp.sh, which compiles the model
# and writes the case's files with NCAR's create_point_data; this runs the model on them and
# writes test/data/noahmp-bondville.json:
#   site, initial   the setup file's values (where the column is, and its starting state)
#   namelist        the whole-number settings of NCAR's example namelist (the physics options)
#   forcing         the eight series of the forcing files, as the model read them
#   runs            each run's namelist changes and what the model wrote
# The first run is NCAR's example namelist over DAYS days, every output step kept; the others
# change one thing each and keep the last step only.
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta

import netCDF4
import numpy as np

SRC, OUT, COMPILER = sys.argv[1], sys.argv[2], sys.argv[3]
RUN = f"{SRC}/hrldas/run"
POINT = f"{SRC}/hrldas/HRLDAS_forcing/run/examples/single_point"
START = datetime(1998, 1, 2)
DAYS, STEP, OUTPUT_STEP = 30, 1800, 10800
FORCING = ["T2D", "Q2D", "PSFC", "U2D", "V2D", "LWDOWN", "SWDOWN", "RAINRATE"]
KEPT = ["SFCRNOFF", "UGDRNOFF", "ECAN", "ETRAN", "EDIR", "SNEQV", "SNOWH", "ACSNOM", "TG", "LH", "HFX", "SOIL_M", "SOIL_T"]


def short(v):
    """A float32 as the shortest number that reads back as it."""
    return float(f"{float(v):.9g}")


def namelist(changes):
    text = open(f"{RUN}/examples/single_point/namelist.hrldas.single_point").read()
    base = {"START_DAY": "02", "KDAY": str(DAYS), "OUTDIR": '"./out/"', "SPLIT_OUTPUT_COUNT": "0", "RESTART_FREQUENCY_HOURS": "0",
            "OUTPUT_TIMESTEP": str(OUTPUT_STEP)}
    for key, value in {**base, **changes}.items():
        text, n = re.subn(rf"(?m)^(\s*{key}\s*=).*$", rf"\g<1> {value}", text)
        assert n == 1, key
    open(f"{RUN}/namelist.hrldas", "w").write(text)


def run(changes):
    subprocess.run(["rm", "-rf", f"{RUN}/out"], check=True)
    os.mkdir(f"{RUN}/out")
    namelist(changes)
    subprocess.run(["./hrldas.exe"], cwd=RUN, check=True, stdout=subprocess.DEVNULL)
    (name,) = [f for f in os.listdir(f"{RUN}/out") if "LDASOUT" in f]
    return netCDF4.Dataset(f"{RUN}/out/{name}")


def column(ds, name, rows):
    """A variable's values at the column: one number a step, or one per layer."""
    v = ds[name]
    a = np.asarray(v[rows]).squeeze(axis=tuple(i for i, d in enumerate(v.dimensions) if d in ("south_north", "west_east")))
    return [[short(x) for x in row] for row in a] if a.ndim == 2 else [short(x) for x in a]


setup = netCDF4.Dataset(f"{POINT}/hrldas_setup_single_point.nc")
one = lambda name: setup[name][:].ravel()
site = {
    "latitude": short(one("XLAT")[0]), "longitude": short(one("XLONG")[0]), "elevation": short(one("HGT")[0]),
    "vegetation": int(one("IVGTYP")[0]), "soil": int(one("ISLTYP")[0]), "deepSoilTemperature": short(one("TMN")[0]),
    "greenMax": short(one("SHDMAX")[0]), "greenMin": short(one("SHDMIN")[0]), "lai": short(one("LAI")[0]),
}
initial = {
    "soilMoisture": [short(x) for x in one("SMOIS")], "soilTemperature": [short(x) for x in one("TSLB")],
    "snowWater": short(one("SNOW")[0]), "snowDepth": short(one("SNODEP")[0]), "canopyWater": short(one("CANWAT")[0]),
    "skinTemperature": short(one("TSK")[0]),
}
layers = [short(x) for x in one("DZS")]
land_use = setup.MMINLU

forcing = {name: [] for name in FORCING}
for i in range(DAYS * 86400 // STEP + 1):
    f = netCDF4.Dataset(f"{POINT}/{START + timedelta(seconds=i * STEP):%Y%m%d%H%M}.LDASIN_DOMAIN1")
    for name in FORCING:
        forcing[name].append(short(f[name][:].ravel()[0]))

runs = []
for label, changes in (
    ("example", {}),
    ("two spin-up loops", {"SPINUP_LOOPS": "2"}),
    ("Xinanjiang runoff, glaciers by the slab scheme", {"SURFACE_RUNOFF_OPTION": "7", "SUBSURFACE_RUNOFF_OPTION": "7", "GLACIER_OPTION": "2"}),
    ("an hourly model step would not divide: output every day", {"OUTPUT_TIMESTEP": "86400"}),
):
    ds = run(changes)
    times = ["".join(t.astype(str)).replace("_", "T") + "Z" for t in ds["Times"][:]]
    rows = slice(None) if label in ("example", "two spin-up loops") else slice(-1, None)
    runs.append({
        "label": label, "namelist": changes, "steps": len(times), "times": times[rows],
        "units": {name: ds[name].units for name in KEPT},
        "values": {name: column(ds, name, rows) for name in KEPT},
    })
    print(label, len(times), "output times; SFCRNOFF", runs[-1]["values"]["SFCRNOFF"][-1], "UGDRNOFF", runs[-1]["values"]["UGDRNOFF"][-1])

example = open(f"{RUN}/examples/single_point/namelist.hrldas.single_point").read()
settings = {k: int(v) for k, v in re.findall(r"(?m)^\s*([A-Z_]+)\s*=\s*(\d+)\s*$", example) if not k.startswith(("START_", "K", "SPLIT_", "RESTART_", "FORCING_", "NOAH_", "OUTPUT_", "NSOIL"))}
height = float(re.search(r"(?m)^\s*ZLVL\s*=\s*([\d.]+)", example).group(1))

git = lambda path: subprocess.run(["git", "-C", path, "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
json.dump({
    "source": "NCAR HRLDAS/Noah-MP single-point example (Bondville, Illinois): hrldas/HRLDAS_forcing/run/examples/single_point and run/examples/single_point",
    "hrldas": git(SRC), "noahmp": git(f"{SRC}/noahmp"), "compiler": COMPILER,
    "start": START.strftime("%Y-%m-%dT%H:%M:%SZ"), "days": DAYS, "step": STEP, "outputStep": OUTPUT_STEP,
    "landUse": land_use, "soilLayers": layers, "forcingHeight": height, "namelist": settings, "site": site, "initial": initial, "forcing": forcing, "runs": runs,
}, open(f"{OUT}/noahmp-bondville.json", "w"), separators=(",", ":"))
print("wrote", f"{OUT}/noahmp-bondville.json", os.path.getsize(f"{OUT}/noahmp-bondville.json"), "bytes")
