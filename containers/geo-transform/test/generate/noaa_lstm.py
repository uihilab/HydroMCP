"""Records what NOAA's own code gives for its LSTM, for the tests of model.noaaLstm.

    python -I noaa_lstm.py <NOAA-OWP/lstm checkout> <folder to write to>

Run by noaa-lstm.sh, in a container with the packages NOAA's code asks for. The model is run
as NOAA's integration test runs it (tests/integration_test.py): its BMI class, the one BMI
configuration the repository ships, and the hourly sample forcing of one basin, a step at a
time. What goes in and what comes out is written to noaa-lstm-reference.json, with the 24
values NOAA's own test expects, read from that test's source.

The sample forcing's temperature is in degrees Celsius, and the model was trained on kelvin
(its scaling centres temperature on 284.6): NOAA's test runs it as it is. So two runs are
recorded, the one NOAA's test makes and the same with the temperature in kelvin, which is what
a caller of the function sends.
"""

import json
import os
import re
import sys
from pathlib import Path

import netCDF4 as nc
import numpy as np
import torch
import yaml

repo, out = Path(sys.argv[1]), Path(sys.argv[2])
sys.path.insert(0, str(repo))
from lstm import bmi_lstm  # noqa: E402

BASIN = "02064000"
HOURS = 2400
CONFIG = repo / f"bmi_config_files/{BASIN}_nh_NLDAS_hourly.yml"
NAMES = {
    "total_precipitation": "atmosphere_water__liquid_equivalent_precipitation_rate",
    "temperature": "land_surface_air__temperature",
    "longwave_radiation": "land_surface_radiation~incoming~longwave__energy_flux",
    "shortwave_radiation": "land_surface_radiation~incoming~shortwave__energy_flux",
    "pressure": "land_surface_air__pressure",
    "specific_humidity": "atmosphere_air_water~vapor__relative_saturation",
    "wind_u": "land_surface_wind__x_component_of_velocity",
    "wind_v": "land_surface_wind__y_component_of_velocity",
}

forcing = nc.Dataset(repo / "data/usgs-streamflow-nldas_hourly.nc", "r")
basins = forcing.variables["basin"][:]
at = int(np.where(basins == BASIN)[0][0])
hours = min(HOURS, forcing.variables["total_precipitation"].shape[1])

# The configuration names the trained model by a path from NOAA's tests folder.
os.chdir(repo / "tests")


def run(kelvin):
    """NOAA's model over the sample hours, from a zero state: the depth and the flow it gives."""
    model = bmi_lstm.bmi_LSTM()
    model.initialize(str(CONFIG))
    depth, flux = np.zeros(hours), np.zeros(hours)
    for t in range(hours):
        for name, bmi_name in NAMES.items():
            value = forcing.variables[name][at, t]
            model.set_value(bmi_name, value + 273.15 if kelvin and name == "temperature" else value)
        model.update()
        model.get_value("land_surface_water__runoff_depth", depth[t : t + 1])
        model.get_value("land_surface_water__runoff_volume_flux", flux[t : t + 1])
    return depth, flux


depth, flux = run(kelvin=False)
depth_k, flux_k = run(kelvin=True)

# NOAA's own expected values, from the source of its test.
source = (repo / "tests/integration_test.py").read_text()
expected = [float(v) for v in re.findall(r"^\s+(\d+\.\d+(?:e-?\d+)?),$", source, re.M)]
assert len(expected) == 24, len(expected)
np.testing.assert_array_almost_equal(depth[:24] * 1000, expected, decimal=6)

config = yaml.safe_load(CONFIG.read_text())
train = yaml.safe_load((repo / "tests" / config["train_cfg_file"]).read_text())
units = {name: getattr(forcing.variables[name], "units", None) for name in ("total_precipitation", "temperature")}
(out / "noaa-lstm-reference.json").write_text(
    json.dumps(
        {
            "what": "NOAA-OWP/lstm's bmi_LSTM, stepped an hour at a time from a zero state, on the sample forcing of one basin",
            "commit": sys.argv[3],
            "ranWith": {"torch": torch.__version__, "numpy": np.__version__, "python": sys.version.split()[0]},
            "model": Path(config["train_cfg_file"]).parent.name,
            "inputs": train["dynamic_inputs"] + train["static_attributes"],
            "target": train["target_variables"][0],
            "config": str(CONFIG.name),
            "site": {"elevation": config["elev_mean"], "slope": config["slope_mean"], "area": config["area_sqkm"]},
            "forcingBasin": BASIN,
            "forcingUnits": units,
            "step": 3600,
            "precipitation": [float(v) for v in forcing.variables["total_precipitation"][at, :hours]],
            # As the sample file holds it, in degrees Celsius.
            "temperature": [float(v) for v in forcing.variables["temperature"][at, :hours]],
            # As NOAA's code gives them: a depth in m over the hour, and a flow in m3/s. First
            # for the forcing as NOAA's test sends it, then with the temperature in kelvin.
            "asNoaaTests": {"depth_m": depth.tolist(), "discharge_m3_s": flux.tolist()},
            "kelvin": {"depth_m": depth_k.tolist(), "discharge_m3_s": flux_k.tolist()},
            "noaaExpected_mm_h": expected,
        }
    )
    + "\n"
)
print(f"{hours} hours of basin {BASIN}; depth {depth.min() * 1000:.4f} to {depth.max() * 1000:.4f} mm/h as NOAA tests it, {depth_k.min() * 1000:.4f} to {depth_k.max() * 1000:.4f} in kelvin; forcing units {units}")
print("precipitation", float(np.min(forcing.variables['total_precipitation'][at, :hours])), "to", float(np.max(forcing.variables['total_precipitation'][at, :hours])),
      "| temperature", float(np.min(forcing.variables['temperature'][at, :hours])), "to", float(np.max(forcing.variables['temperature'][at, :hours])))
