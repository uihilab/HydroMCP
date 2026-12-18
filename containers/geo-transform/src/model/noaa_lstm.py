"""NOAA's LSTM for streamflow, run over hourly series: the work of the service's op
model.noaaLstm (noaa-lstm.mjs), which writes a folder for it and reads what it
leaves.

    python3 noaa_lstm.py <folder>

The model is NOAA-OWP/lstm's, as the image holds it (the Dockerfile's stage noaa-lstm): the
class that defines the network and the weights NOAA trained, with the scaling it was trained
under. The folder holds job.json and x.f64, a row an hour and a value an input, in the order
the model reads them. The script leaves depth.f64, the runoff the model gives over each hour
in mm, and result.json.

The arithmetic is NOAA's (lstm/bmi_lstm.py): the inputs less their centre and over their
scale, the network from a state of zeros, its output times the target's scale plus its centre,
and no runoff below 0. NOAA's code steps the network an hour at a time and carries its state;
here the hours go through in one pass, which is the same network on the same state.
"""

import json
import os
import sys
import time

import numpy as np
import torch

from nn import Refusal, pick_device, threads_for


def main():
    began = time.time()
    folder = sys.argv[1]
    with open(os.path.join(folder, "job.json")) as f:
        job = json.load(f)
    home = job["home"]
    sys.path.insert(0, home)
    from nextgen_cuda_lstm import Nextgen_CudaLSTM

    rows, names = job["rows"], job["inputs"]
    x = np.fromfile(os.path.join(folder, "x.f64"), dtype="<f8")
    if x.size != rows * len(names):
        raise RuntimeError(f"x.f64 holds {x.size} values, not {rows} x {len(names)}")
    x = x.reshape(rows, len(names))

    try:
        device, why = pick_device(job)
        threads = threads_for(job)
        torch.set_num_threads(threads)

        model = Nextgen_CudaLSTM(input_size=len(names), hidden_layer_size=job["hidden"], output_size=1, batch_size=1, seq_length=rows)
        # The weights as NOAA's code loads them: NeuralHydrology names the last layer its own way.
        trained = torch.load(os.path.join(home, job["weights"]), map_location="cpu", weights_only=True)
        trained["head.weight"] = trained.pop("head.net.0.weight")
        trained["head.bias"] = trained.pop("head.net.0.bias")
        model.load_state_dict({name: trained[name] for name in model.state_dict().keys()})
        model.to(device).eval()

        scaled = (x - np.array(job["center"])) / np.array(job["scale"])
        zeros = torch.zeros(1, 1, job["hidden"], device=device)
        with torch.no_grad():
            out, _, _ = model.forward(torch.tensor(scaled, device=device), zeros, zeros.clone())
        depth = out[:, 0, 0].cpu().numpy().astype(np.float64) * job["targetScale"] + job["targetCenter"]
        below = int((depth < 0).sum())
        np.maximum(depth, 0.0).astype("<f8").tofile(os.path.join(folder, "depth.f64"))
        result = {"device": "gpu" if device == "cuda" else "cpu", "deviceWhy": why, "threads": threads, "torch": torch.__version__, "belowZero": below}
    except Refusal as e:
        result = {"error": str(e)}
    except torch.OutOfMemoryError:
        result = {"error": "the run needs more memory than the GPU has for it. settings.device 'cpu' runs it in the container's memory, or run a shorter period."}
    result["seconds"] = round(time.time() - began, 3)
    with open(os.path.join(folder, "result.json"), "w") as f:
        json.dump(result, f)


if __name__ == "__main__":
    main()
