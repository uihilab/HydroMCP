"""A network trained on series, or run on them: the work of the service's ops model.nnTrain and
model.nnPredict (nn.mjs), which write a folder for it and read what it leaves.

    python3 nn.py <folder>

The folder holds job.json and the series as raw little-endian float64: x.f64, a row a time and
a value an input, and for training y.f64, the target, NaN where it has no value. Training
leaves weights.f32 and predicting pred.f64, each with result.json. A refusal is result.json's
`error`, in words for the caller; anything else that goes wrong is a traceback on stderr.

Every setting comes from job.json. The script has no defaults of its own, caps no setting and
fetches nothing. What a run can have is what the machine has, found here as it runs: the cores
Docker allows, the GPU and its memory, and the time the call is given.
"""

import json
import math
import os
import sys
import time

import numpy as np
import torch
from torch import nn

class Refusal(Exception):
    """What the caller can change. Its words go to the reply as they are."""


def allowed_cores():
    """The cores this process may use: its affinity, and Docker's limit when it has one.
    PyTorch reads neither: under a limit of 4 cores it started 24 threads."""
    cores = len(os.sched_getaffinity(0))
    try:
        with open("/sys/fs/cgroup/cpu.max") as f:
            quota, period = f.read().split()
        if quota != "max":
            cores = min(cores, max(1, math.ceil(int(quota) / int(period))))
    except (OSError, ValueError):
        pass
    return cores


def threads_for(job):
    """Threads the run takes on the CPU: the call's settings.threads, else every core the
    container allows, or fewer where the server says (HYDRO_NN_THREADS). Never the load: the
    order PyTorch adds a sum's parts in follows the thread count, so the same seed on another
    count gives slightly other weights. Runs take turns (nn.mjs), so a count is the machine's."""
    if job.get("threads") is not None:
        return int(job["threads"])
    cores = allowed_cores()
    return cores if job["maxThreads"] is None else max(1, min(cores, int(job["maxThreads"])))


def repeatable(seed):
    """The same seed gives the same weights on the same device, threads and PyTorch: the GPU's
    LSTM kernels are made to give one answer (cuBLAS's workspace is set by nn.mjs)."""
    torch.manual_seed(seed)
    torch.backends.cudnn.deterministic = True
    torch.backends.cudnn.benchmark = False
    torch.use_deterministic_algorithms(True, warn_only=True)


def gb(n):
    return f"{n / 2**30:.1f} GB"


def pick_device(job):
    """Where the run goes, and why there: the GPU when PyTorch sees one, else the CPU."""
    asked, build = job["device"], job["build"]
    if asked == "cpu":
        return "cpu", "settings.device is 'cpu'"
    if torch.cuda.is_available():
        free, total = torch.cuda.mem_get_info()
        return "cuda", f"{torch.cuda.get_device_name(0)}, {gb(free)} free of {gb(total)}"
    if build == "cpu":
        why = "this image holds PyTorch's CPU build (HYDRO_TORCH=cpu; 'gpu' builds the one that uses a GPU)"
    else:
        why = "the container was given no GPU (docker-compose.gpu.yml gives it the machine's)"
    if asked == "gpu":
        raise Refusal(f"settings.device is 'gpu', and {why}. 'auto' runs on the CPU when there is no GPU to use.")
    return "cpu", why


class Net(nn.Module):
    """An LSTM read at its last step, and one linear layer from there to the target."""

    def __init__(self, features, hidden, layers, dropout):
        super().__init__()
        self.lstm = nn.LSTM(features, hidden, num_layers=layers, batch_first=True, dropout=dropout if layers > 1 else 0.0)
        self.drop = nn.Dropout(dropout)
        self.head = nn.Linear(hidden, 1)

    def forward(self, x):
        out, _ = self.lstm(x)
        return self.head(self.drop(out[:, -1])).squeeze(-1)


def build(job, features):
    if job["kind"] != "lstm":
        raise Refusal(f"settings.kind is '{job['kind']}', and the one kind of model there is is 'lstm'")
    net = Net(features, job["hidden"], job["layers"], job["dropout"])
    # The forget gate's bias to start from (neuralhydrology's initial_forget_bias): PyTorch's
    # gates are input, forget, cell, output, each `hidden` long, in both biases.
    if job.get("forgetBias") is not None:
        h = job["hidden"]
        with torch.no_grad():
            for name, value in net.lstm.named_parameters():
                if name.startswith("bias_ih"):
                    value[h : 2 * h] = job["forgetBias"]
                elif name.startswith("bias_hh"):
                    value[h : 2 * h] = 0.0
    return net


# The target as the network learns it, and back: log(1 + y), or the square root.
TRANSFORMS = {
    "none": (lambda y: y, lambda v: v),
    # Back from either at 0 and above: the network's value is unbounded, and below its 0 the way
    # back would give a value under the 0 the target was refused below (expm1 down to -1).
    "log": (np.log1p, lambda v: np.expm1(np.maximum(v, 0.0))),
    "sqrt": (np.sqrt, lambda v: np.square(np.maximum(v, 0.0))),
}


# Values float32, the network's numbers, holds: beyond it a value is infinite to the network.
LARGEST = 1e30


def read_series(folder, job):
    rows, features = job["rows"], len(job["inputs"])
    x = np.fromfile(os.path.join(folder, "x.f64"), dtype="<f8")
    if x.size != rows * features:
        raise RuntimeError(f"x.f64 holds {x.size} values, not {rows} x {features}")
    x = x.reshape(rows, features)
    big = np.abs(np.nan_to_num(x)) > LARGEST
    if big.any():
        r, k = (int(v) for v in np.argwhere(big)[0])
        raise Refusal(f"series.inputs.{job['inputs'][k]} has {x[r, k]:g} at row {r}, too large for the network's numbers (float32): no value can be over {LARGEST:g}")
    return x


def whole_windows(x, lookback):
    """For each row, whether the `lookback` rows ending at it all hold every input."""
    missing = (~np.isfinite(x).all(axis=1)).astype(np.int64)
    run = np.cumsum(missing)
    before = np.concatenate([np.zeros(lookback, dtype=np.int64), run[:-lookback]]) if len(run) > lookback else np.zeros(len(run), dtype=np.int64)
    whole = (run - before) == 0
    whole[: lookback - 1] = False
    return whole


def scores(observed, predicted):
    """How well `predicted` gives `observed`, in the target's own units."""
    err = predicted - observed
    spread = float(((observed - observed.mean()) ** 2).sum())
    return {
        "nse": None if spread == 0 else float(1 - (err**2).sum() / spread),
        "rmse": float(math.sqrt((err**2).mean())),
        "bias": float(err.mean()),
        "n": int(observed.size),
    }


def train(job, folder, began):
    x = read_series(folder, job)
    y = np.fromfile(os.path.join(folder, "y.f64"), dtype="<f8")
    if (np.abs(np.nan_to_num(y)) > LARGEST).any():
        raise Refusal(f"series.target has a value over {LARGEST:g}, too large for the network's numbers (float32)")
    lookback, batch, epochs = job["lookback"], job["batchSize"], job["epochs"]
    forward, backward = TRANSFORMS[job.get("targetTransform", "none")]
    if job.get("targetTransform", "none") != "none":
        low = np.nanmin(y)
        if low < 0:
            raise Refusal(f"settings.targetTransform is '{job['targetTransform']}', and the target has values below 0 (the least {low:g}): it takes 0 and above")
    y_raw = y
    y = forward(y)

    whole = whole_windows(x, lookback)
    placed = np.isfinite(y)
    placed[: lookback - 1] = False
    ends = np.nonzero(placed & whole)[0]
    with_gaps = int((placed & ~whole).sum())
    held = int(round(ends.size * job["validationFraction"]))
    n = ends.size - held
    if n < 1:
        raise Refusal(
            f"{ends.size} time(s) have a target value and the {lookback} steps of inputs to it"
            + (f", and {held} are held out" if held else "")
            + ": there is none to train on. Give a longer record, a shorter settings.lookback, or a smaller settings.validationFraction."
        )
    train_ends, held_ends = ends[:n], ends[n:]

    # The scaling is of the part trained on: the held-out part stays unseen.
    seen = x[: train_ends[-1] + 1]
    x_mean, x_std = np.nanmean(seen, axis=0), np.nanstd(seen, axis=0)
    constant = [job["inputs"][k] for k in range(x.shape[1]) if not x_std[k] > 0]
    x_std[~(x_std > 0)] = 1.0
    y_seen = y[train_ends]
    y_mean, y_std = float(y_seen.mean()), float(y_seen.std())
    if not y_std > 0:
        raise Refusal(f"the target is {y_raw[train_ends][0]} at every time trained on: there is nothing to learn")

    device, why = pick_device(job)
    threads = threads_for(job)
    torch.set_num_threads(threads)

    repeatable(job["seed"])
    order = torch.Generator().manual_seed(job["seed"])
    model = build(job, x.shape[1]).to(device)
    optimizer = torch.optim.Adam(model.parameters(), lr=job["learningRate"], weight_decay=job.get("weightDecay", 0.0))
    # A learning rate from an epoch on, as neuralhydrology's {epoch: rate} schedule.
    schedule = {int(k): float(v) for k, v in (job.get("learningRateSchedule") or {}).items()}

    xs = torch.from_numpy(np.nan_to_num((x - x_mean) / x_std).astype(np.float32)).to(device)
    ys = torch.from_numpy(np.nan_to_num((y - y_mean) / y_std).astype(np.float32)).to(device)
    offsets = torch.arange(-lookback + 1, 1, device=device)
    train_at = torch.from_numpy(train_ends).to(device)
    held_at = torch.from_numpy(held_ends).to(device)

    def values_at(at):
        """The network's value at each end in `at`, scaled as it learns them, settings.batchSize
        windows at a time: a smaller batch takes less memory here too."""
        model.eval()
        out = []
        with torch.no_grad():
            for b in range(0, at.numel(), batch):
                idx = at[b : b + batch]
                out.append(model(xs[idx[:, None] + offsets]))
        return torch.cat(out) if out else torch.empty(0, device=device)

    batches = math.ceil(n / batch)
    history = {"loss": [], "validationLoss": []}
    # A run followed as a job is read while it runs: progress.json says where it
    # is, and a file named cancel asks it to stop. Both are in the run's folder.
    cancel_path = os.path.join(folder, "cancel")
    progress_path = os.path.join(folder, "progress.json")
    progress = {"written": 0.0, "began": None}

    def report(epoch, batch_done, phase="training"):
        """Where the run is: the epochs done, the batch of the one under way, the losses so far
        and the seconds since training began. Replaced whole, so no reader sees half of it."""
        trained = time.time() - progress["began"] if progress["began"] else 0.0
        state = {
            "phase": phase, "epochsDone": len(history["loss"]), "epochs": epochs, "epoch": epoch, "batch": batch_done, "batches": batches,
            "loss": history["loss"], "validationLoss": history["validationLoss"], "trainingSeconds": round(trained, 3), "seconds": round(time.time() - began, 3),
        }
        with open(progress_path + ".tmp", "w") as f:
            json.dump(finite(state), f, allow_nan=False)
        os.replace(progress_path + ".tmp", progress_path)
        progress["written"] = time.time()

    # A run with no time limit (one followed as a job) is stopped only by its epochs, early
    # stopping or a cancel.
    limit = job.get("timeLimitS")
    best, best_epoch, best_state = math.inf, 0, None
    stopped = None
    patience = job.get("patience")
    since_best = 0
    # No run is refused for its length: it stops when the call's time is nearly up, between
    # batches, keeping the best weights it has, and the reply says how far it got. Kept back for
    # what comes after training: a pass over every window, without gradients, at the rate the
    # held-out pass of each epoch is timed at (before the first, a third of a training step's),
    # and the weights written.
    fastest = math.inf
    scoring = math.inf
    partial = 0
    def time_up():
        if limit is None or not math.isfinite(fastest):
            return False
        per = scoring if math.isfinite(scoring) else fastest / batch / 3
        after = per * (n + held) * 1.5 + 3
        return time.time() - began + after > limit

    start_s = time.time() - began
    progress["began"] = time.time()
    report(1, 0)

    for epoch in range(1, epochs + 1):
        epoch_began = time.time()
        # Key 0 is the rate to start with; a key n, the rate from epoch n on (epochs count from 1).
        rate = schedule.get(epoch, schedule.get(0) if epoch == 1 else None)
        if rate is not None:
            for group in optimizer.param_groups:
                group["lr"] = rate
        model.train()
        perm = torch.randperm(n, generator=order).to(device)
        total = 0.0
        done = 0
        for k in range(batches):
            if time_up():
                stopped = "time"
                partial = k
                break
            # Asked to stop: between batches, as for time, keeping the best weights it has.
            if os.path.exists(cancel_path):
                stopped = "cancelled"
                partial = k
                break
            batch_began = time.time()
            idx = train_at[perm[k * batch : (k + 1) * batch]]
            loss = nn.functional.mse_loss(model(xs[idx[:, None] + offsets]), ys[idx])
            optimizer.zero_grad()
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), job["gradientClip"])
            optimizer.step()
            total += loss.item() * idx.numel()
            done += idx.numel()
            # The first batch is slow as the libraries load and the threads start: the fastest
            # of the rest is the rate.
            if k > 0 or epoch > 1:
                fastest = min(fastest, time.time() - batch_began)
            # Inside a long epoch, every 2 s.
            if time.time() - progress["written"] >= 2:
                report(epoch, k + 1)
        if stopped and not done:
            break
        history["loss"].append(total / done)
        if not math.isfinite(history["loss"][-1]):
            raise Refusal(f"the loss stopped being a number in epoch {epoch}: the training diverged. Lower settings.learningRate.")
        if held:
            pass_began = time.time()
            held_loss = float(nn.functional.mse_loss(values_at(held_at), ys[held_at]).item())
            scoring = min(scoring, (time.time() - pass_began) / held)
            history["validationLoss"].append(held_loss)
            if held_loss < best:
                best, best_epoch, since_best = held_loss, epoch, 0
                best_state = {name: value.detach().clone() for name, value in model.state_dict().items()}
            else:
                since_best += 1
        if not stopped:
            report(epoch + 1 if epoch < epochs else epoch, 0)
        if stopped:
            break
        if epoch < epochs and os.path.exists(cancel_path):
            stopped = "cancelled"
            break
        # Another epoch as long as this one would not end inside the time: stop here. An epoch of
        # one large batch has no rate to check between its batches.
        if limit is not None and epoch < epochs and time.time() - began + 1.5 * (time.time() - epoch_began) > limit:
            stopped = "time"
            break
        # Early stopping: the held-out loss has not improved for settings.patience epochs.
        if held and patience is not None and since_best >= patience and epoch < epochs:
            stopped = "patience"
            break
    ran = len(history["loss"])
    if ran == 0 and stopped == "cancelled":
        raise Refusal("the run was stopped before one batch was trained, and there is no model to keep")
    if ran == 0:
        raise Refusal(f"the call's time ran out before one batch of {batch} windows was trained ({round(job['timeLimitS'])} s): a smaller settings.batchSize, a shorter settings.lookback or fewer settings.hidden units takes less a batch")
    if held and best_state is not None:
        model.load_state_dict(best_state)
    else:
        best_epoch = ran

    def in_units(at, at_rows):
        return scores(y_raw[at_rows], backward(values_at(at).cpu().numpy().astype(np.float64) * y_std + y_mean))

    layout, flat = [], []
    for name, value in model.state_dict().items():
        layout.append({"name": name, "shape": list(value.shape)})
        flat.append(value.detach().cpu().numpy().astype("<f4").ravel())
    np.concatenate(flat).tofile(os.path.join(folder, "weights.f32"))

    result = {
        "device": "gpu" if device == "cuda" else "cpu",
        "deviceWhy": why,
        "threads": threads,
        "torch": torch.__version__,
        "samples": {"training": int(n), "validation": int(held), "withGaps": with_gaps, "first": int(train_ends[0]), "lastTraining": int(train_ends[-1]), "last": int(ends[-1])},
        "epochs": ran,
        "epochBatches": {"done": partial, "of": batches} if stopped in ("time", "cancelled") and partial else None,
        "keptEpoch": best_epoch,
        "stopped": stopped,
        "history": history,
        "scaling": {
            "inputs": [{"mean": float(x_mean[k]), "std": float(x_std[k]), "min": float(np.nanmin(seen[:, k])), "max": float(np.nanmax(seen[:, k]))} for k in range(x.shape[1])],
            "target": {"mean": y_mean, "std": y_std, "min": float(y_raw[train_ends].min()), "max": float(y_raw[train_ends].max()), "transform": job.get("targetTransform", "none")},
        },
        "constantInputs": constant,
        "constantValues": [float(x_mean[k]) for k in range(x.shape[1]) if job["inputs"][k] in constant],
        "weights": {"layout": layout, "count": int(sum(a.size for a in flat))},
        "startS": round(start_s, 3),
    }
    report(ran, 0, "scoring")
    # Written before the scoring, which passes over every window: a run stopped from outside
    # while it is scored still has the weights it kept, and the service stores them unscored.
    with open(os.path.join(folder, "partial.json"), "w") as f:
        json.dump(finite({**result, "seconds": round(time.time() - began, 3)}), f, allow_nan=False)
    result["scores"] = {"training": in_units(train_at, train_ends), **({"validation": in_units(held_at, held_ends)} if held else {})}
    return result


def predict(job, folder, began):
    x = read_series(folder, job)
    lookback = job["lookback"]
    device, why = pick_device(job)
    threads = threads_for(job)
    torch.set_num_threads(threads)
    repeatable(0)

    model = build(job, x.shape[1])
    flat = np.fromfile(os.path.join(folder, "weights.f32"), dtype="<f4")
    sizes = [int(np.prod(part["shape"])) for part in job["weights"]["layout"]]
    if sum(sizes) != flat.size:
        raise Refusal(f"the stored model holds {flat.size} weights, and its own record of them describes {sum(sizes)}: it is not a model this function wrote, or it was changed")
    state, at = {}, 0
    for part, size in zip(job["weights"]["layout"], sizes):
        state[part["name"]] = torch.from_numpy(flat[at : at + size].astype(np.float32).reshape(part["shape"]))
        at += size
    try:
        model.load_state_dict(state)
    except RuntimeError as e:
        raise Refusal(f"the stored model's weights do not fit the network its record describes ({str(e).splitlines()[0]}): it is not a model this function wrote, or it was changed") from None
    model.to(device).eval()

    scale = job["scaling"]
    mean = np.array([s["mean"] for s in scale["inputs"]])
    std = np.array([s["std"] for s in scale["inputs"]])
    whole = whole_windows(x, lookback)
    ends = np.nonzero(whole)[0]
    xs = torch.from_numpy(np.nan_to_num((x - mean) / std).astype(np.float32)).to(device)
    offsets = torch.arange(-lookback + 1, 1, device=device)
    out = np.full(x.shape[0], np.nan)
    start_s = time.time() - began
    with torch.no_grad():
        for b in range(0, ends.size, job["batchSize"]):
            idx = torch.from_numpy(ends[b : b + job["batchSize"]]).to(device)
            out[ends[b : b + job["batchSize"]]] = model(xs[idx[:, None] + offsets]).cpu().numpy().astype(np.float64) * scale["target"]["std"] + scale["target"]["mean"]
    out = TRANSFORMS[scale["target"].get("transform", "none")][1](out)
    out.astype("<f8").tofile(os.path.join(folder, "pred.f64"))
    return {"device": "gpu" if device == "cuda" else "cpu", "deviceWhy": why, "threads": threads, "torch": torch.__version__, "predicted": int(ends.size), "startS": round(start_s, 3)}


SMALLER = "A smaller settings.batchSize takes less at once, and so do a shorter settings.lookback and fewer settings.hidden units"


def main():
    began = time.time()
    folder = sys.argv[1]
    with open(os.path.join(folder, "job.json")) as f:
        job = json.load(f)
    # No size is refused ahead of the run: it is given what the machine has. Should the
    # container's memory run out, this process is the one to end, and not the service that
    # started it or another call's work.
    try:
        with open("/proc/self/oom_score_adj", "w") as f:
            f.write("1000")
    except OSError:
        pass
    try:
        result = (train if job["mode"] == "train" else predict)(job, folder, began)
    except Refusal as e:
        result = {"error": str(e)}
    except torch.OutOfMemoryError:
        result = {"error": f"the run needs more memory than the GPU has for it ({gb(torch.cuda.mem_get_info()[1])} in all, less what other programs hold). {SMALLER}; settings.device 'cpu' runs it in the container's memory."}
    except (MemoryError, RuntimeError) as e:
        # PyTorch's words for memory it could not get on the CPU.
        if not isinstance(e, MemoryError) and not any(s in str(e).lower() for s in ("not enough memory", "can't allocate", "cannot allocate", "bad_alloc")):
            raise
        result = {"error": f"the run needs more memory than the container has for it (the server's HYDRO_MEMORY_LIMIT gives it more). {SMALLER}."}
    result["seconds"] = round(time.time() - began, 3)
    with open(os.path.join(folder, "result.json"), "w") as f:
        json.dump(finite(result), f, allow_nan=False)


def finite(v):
    """A result with no NaN or infinity in it, which JSON cannot hold: null in their place."""
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if isinstance(v, dict):
        return {k: finite(x) for k, x in v.items()}
    if isinstance(v, list):
        return [finite(x) for x in v]
    return v


if __name__ == "__main__":
    main()
