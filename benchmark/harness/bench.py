#!/usr/bin/env python3
"""Shrike benchmark harness. Protocol and methodology: ../README.md.

  bench.py --app tauri=<.app|binary> [--app native=...] [--phases launch,cold,typing,scroll,size]
           [--runs 20] [--corpus small,medium,large] [--out results/]
  bench.py summarize <results/raw/<timestamp>>

Stdlib only; must run on macOS /usr/bin/python3 (3.9), so no 3.10+ syntax.
"""
import argparse, csv, json, math, os, platform, plistlib, re, shlex, signal, statistics
import subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor

MAC = sys.platform == "darwin"
HERE = os.path.dirname(os.path.abspath(__file__))
HARNESS_ENV = {"BENCH_DOC", "BENCH_LOG", "BENCH_AUTOTYPE", "BENCH_SCROLL", "BENCH_EXIT_ON_DONE"}  # others (e.g. BENCH_TEXTKIT) pass through
PHASE_CORPORA = {"launch": None, "cold": None, "typing": {"medium", "large"}, "scroll": {"large"}, "size": None}
COLD_RUNS = 5
WEBKIT = re.compile(r"com\.apple\.WebKit\.|WebKit(Web|Network|GPU)Process")
WEBKIT_HOSTS = ["Safari", "Safari Technology Preview", "Mail", "Messages", "Notes", "App Store",
                "News", "Books", "Stocks", "Weather"]  # running any of these skews WebKit numbers
METRICS = [  # (phase, metric) in summary order
    ("launch", "shown_ms"), ("launch", "ready_ms"), ("launch", "idle_mem_mb"),
    ("cold", "shown_ms"), ("cold", "ready_ms"),
    ("typing", "key_latency_ms"), ("typing", "coalesced_keys"), ("typing", "mem_after_typing_mb"),
    ("scroll", "long_frames"), ("scroll", "frames"), ("scroll", "long_frame_pct"),
    ("size", "size_mb")]


class RunFailure(Exception):
    pass


def sh(cmd):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=60).stdout
    except (OSError, subprocess.SubprocessError) as e:
        return "<%s failed: %s>" % (cmd[0], e)


# ---- processes ----
def ps():
    """{pid: (ppid, args)} for every live (non-zombie) process. Raises if ps fails: an empty
    table would pass preflight and "confirm" cleanup."""
    procs = {}
    out = subprocess.run(["ps", "-A", "-o", "pid=,ppid=,stat=,args="], capture_output=True, text=True,
                         timeout=30, check=True).stdout
    for line in out.splitlines():
        f = line.split(None, 3)
        if len(f) >= 3 and f[0].isdigit() and not f[2].startswith("Z"):
            procs[int(f[0])] = (int(f[1]), f[3] if len(f) > 3 else "")
    return procs


def descendants(procs, root):
    kids, out, todo = {}, set(), [root]
    for pid, (ppid, _) in procs.items():
        kids.setdefault(ppid, []).append(pid)
    while todo:
        for k in kids.get(todo.pop(), []):
            if k not in out:
                out.add(k)
                todo.append(k)
    return out


def new_webkit(procs, before):
    """WebKit helper processes that appeared after spawn. On macOS they're launchd children,
    not app children, so the tree alone misses them."""
    return {p for p, (_, a) in procs.items() if p not in before and WEBKIT.search(a)}


def app_pid(procs, proc, binary):
    """The app's pid: the spawned process, or (with --wrap) the descendant running the binary."""
    if proc.pid in procs and procs[proc.pid][1].startswith(binary):
        return proc.pid
    for p in sorted(descendants(procs, proc.pid)):
        if procs[p][1].startswith(binary):
            return p
    raise RunFailure("app process not found under pid %d" % proc.pid)


def kill_tree(proc, before):
    """SIGTERM then SIGKILL the spawned tree + new WebKit processes; wait until all are gone.
    Victims accumulate across scans because orphans get reparented away from the tree."""
    victims = set()
    for sig in (signal.SIGTERM, signal.SIGKILL):
        procs = ps()
        victims |= descendants(procs, proc.pid) | new_webkit(procs, before) | {proc.pid}
        try:
            os.killpg(proc.pid, sig)
        except OSError:
            pass
        for p in victims:
            try:
                os.kill(p, sig)
            except OSError:
                pass
        end = time.time() + 3
        while time.time() < end:
            procs = ps()
            victims |= new_webkit(procs, before)
            if proc.poll() is not None and not (victims - {proc.pid}) & set(procs):
                return
            time.sleep(0.05)
    return sorted((victims - {proc.pid}) & set(ps()))  # survivors


# ---- memory ----
def footprint_mb(pid):
    out = sh(["footprint", str(pid)])
    m = re.search(r"(?:phys_)?[Ff]ootprint:\s*([\d.,]+)\s*([KMG])B", out)
    if not m:
        return None
    return float(m.group(1).replace(",", "")) * {"K": 1 / 1024, "M": 1, "G": 1024}[m.group(2)]


def pss_mb(pid):
    try:
        with open("/proc/%d/smaps_rollup" % pid) as f:
            for line in f:
                if line.startswith("Pss:"):
                    return int(line.split()[1]) / 1024
    except OSError:
        pass
    return None


def memory(proc, binary, before):
    """macOS: footprint; Linux: PSS. App + descendants + WebKit processes new since spawn."""
    procs = ps()
    pid = app_pid(procs, proc, binary)
    pids = sorted(({pid} | descendants(procs, pid) | new_webkit(procs, before)) & set(procs))
    with ThreadPoolExecutor(len(pids)) as pool:  # footprint takes ~0.3 s per pid
        mbs = list(pool.map(footprint_mb if MAC else pss_mb, pids))
    parts, total = [], 0.0
    for p, mb in zip(pids, mbs):
        a = procs[p][1]
        name = a.split("/MacOS/")[-1] if "/MacOS/" in a else os.path.basename(a.split()[0])
        if mb is None:  # strict: an undercounted total would look like a win
            raise RunFailure("memory unreadable for pid %d (%s)" % (p, name))
        parts.append([p, name, round(mb, 2)])
        total += mb
    return round(total, 2), parts


# ---- one run ----
class Tail:
    """Incrementally parses the app's JSONL log; `seen` maps event name → its first occurrence."""
    def __init__(self, path):
        self.path, self.pos, self.events, self.seen = path, 0, [], {}

    def poll(self):
        try:
            with open(self.path, "rb") as f:
                f.seek(self.pos)
                data = f.read()
        except OSError:
            return
        end = data.rfind(b"\n") + 1
        self.pos += end
        for line in data[:end].splitlines():
            if line.strip():
                e = json.loads(line)
                self.events.append(e)
                self.seen.setdefault(e.get("ev"), e)

    def of(self, ev):
        return [e for e in self.events if e.get("ev") == ev]


def wait_for(proc, tail, ev, deadline, timeout):
    while True:
        tail.poll()
        if "error" in tail.seen:
            raise RunFailure("app error: %s" % str(tail.seen["error"].get("msg", ""))[:300])
        if ev in tail.seen:
            return tail.seen[ev]
        if proc.poll() is not None:
            raise RunFailure("exited (code %s) before '%s'" % (proc.returncode, ev))
        if time.time() > deadline:
            raise RunFailure("timeout after %gs waiting for '%s'" % (timeout, ev))
        time.sleep(0.2)  # timings come from the app's own timestamps; polling faster buys nothing


def pct(xs, q):
    """Nearest-rank percentile."""
    xs = sorted(xs)
    return xs[max(0, math.ceil(q / 100 * len(xs)) - 1)]


def run_once(ctx, app, phase, corpus, cpath, idx, block):
    tag = "%s-%s-%s-%02d" % (phase, corpus, app["name"], idx)
    logp = os.path.join(ctx.raw, tag + ".jsonl")
    env = {k: v for k, v in os.environ.items() if k not in HARNESS_ENV}
    env.update(BENCH_DOC=cpath, BENCH_LOG=logp)
    env.update({"typing": {"BENCH_AUTOTYPE": str(ctx.args.autotype)}, "scroll": {"BENCH_SCROLL": "1"}}.get(phase, {}))
    rec = {"app": app["name"], "phase": phase, "corpus": corpus, "run": idx, "block": block,
           "log": tag + ".jsonl", "metrics": {}, "failure": None}
    if phase == "cold":
        if not wait_webkit_gone():
            rec["failure"] = "WebKit processes still alive: not a cold start"
            return rec
        try:  # -n: never prompt (an expired sudo session must not hang an unattended run)
            subprocess.run(["sudo", "-n", "purge"], check=True, timeout=120, capture_output=True)
        except (OSError, subprocess.SubprocessError) as e:
            rec["failure"] = "sudo purge failed: %s" % e
            return rec
    before = set(ps())
    out = open(os.path.join(ctx.raw, tag + ".out"), "wb")
    t0 = time.time() * 1000  # epoch ms, same clock as the app's timestamps
    proc = subprocess.Popen(ctx.wrap + [app["bin"]], env=env, stdin=subprocess.DEVNULL,
                            stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
    try:
        tail, timeout = Tail(logp), ctx.args.timeout
        deadline = time.time() + timeout
        m = rec["metrics"]
        if phase in ("launch", "cold"):
            ready = wait_for(proc, tail, "ready", deadline, timeout)
            m["shown_ms"] = round(tail.seen["shown"]["t"] - t0, 1)
            m["ready_ms"] = round(ready["t"] - t0, 1)
            if phase == "launch":
                time.sleep(max(0, (ready["t"] + 2000) / 1000 - time.time()))
                m["idle_mem_mb"], rec["mem_parts"] = memory(proc, app["bin"], before)
        else:
            wait_for(proc, tail, "done", deadline, timeout)
            if phase == "typing":
                keys = {e["id"]: e["t"] for e in tail.of("key")}
                paints = {e["id"]: e["t"] for e in tail.of("paint")}
                lat = [round(paints[i] - keys[i], 2) for i in sorted(paints) if i in keys]
                if not lat:
                    raise RunFailure("no key/paint pairs in log")
                m["key_latency_ms"] = lat  # a list: pooled over runs in the summary
                m["coalesced_keys"] = len(keys) - len(lat)
                m["mem_after_typing_mb"], rec["mem_parts"] = memory(proc, app["bin"], before)
            else:
                dts = [e["dt"] for e in tail.of("frame")][1:]  # 1st dt: setup
                if len(dts) < 30:  # 5 s of scrolling; fewer means the probe didn't run, not a fast app
                    raise RunFailure("only %d scroll frames" % len(dts))
                limit = 1.5 * 1000 / ctx.args.refresh_hz
                m["frames"] = len(dts)
                m["long_frames"] = sum(1 for d in dts if d > limit)
                m["long_frame_pct"] = round(100 * m["long_frames"] / max(1, len(dts)), 2)
    except Exception as e:  # incl. malformed log, missing event: record it, keep going
        rec["failure"] = str(e) if isinstance(e, RunFailure) else "%s: %s" % (type(e).__name__, e)
    finally:
        left = kill_tree(proc, before)
        out.close()
        if left:  # survivors would leak into the next run's baseline: stop the benchmark
            rec["failure"], rec["fatal"] = "could not kill pids %s" % left, True
    return rec


def wait_webkit_gone(limit=10):
    """True once no WebKit process exists at all (cold start prerequisite)."""
    end = time.time() + limit
    while time.time() < end:
        if not new_webkit(ps(), set()):
            return True
        time.sleep(0.2)
    return False


# ---- machine state ----
def therm():
    """(raw pmset text, warning?) — macOS only."""
    if not MAC:
        return "", False
    out = sh(["pmset", "-g", "therm"])
    warn = False
    for line in out.lower().splitlines():
        if "warning level" in line and "no " not in line:
            warn = True
        lim = re.search(r"cpu_speed_limit\s*=\s*(\d+)", line)
        if lim and int(lim.group(1)) < 100:
            warn = True
    return out.strip(), warn


def machine_info(args):
    info = {"system": platform.system(), "platform": platform.platform(), "python": platform.python_version(),
            "refresh_hz": args.refresh_hz, "wrap": args.wrap, "runs": args.runs,
            "env": {k: v for k, v in os.environ.items() if k.startswith("BENCH_") and k not in HARNESS_ENV}}
    if MAC:
        info["os"] = " ".join(sh(["sw_vers"]).split())
        info["cpu"] = sh(["sysctl", "-n", "machdep.cpu.brand_string"]).strip()
        info["power"] = sh(["pmset", "-g", "batt"]).strip()
    else:
        info["os"], info["cpu"] = info["platform"], platform.processor()
    return info


def preflight(args, apps):
    procs = ps()
    problems = []
    for a in apps:
        stray = [p for p, (_, cmd) in procs.items() if cmd.startswith(a["bin"])]
        if stray:
            problems.append("%s already running (pids %s)" % (a["name"], stray))
    if MAC:
        for host in WEBKIT_HOSTS:
            if any("/%s.app/Contents/MacOS/" % host in cmd for _, cmd in procs.values()):
                problems.append("%s is running (WebKit host: skews startup + memory)" % host)
        if "AC Power" not in sh(["pmset", "-g", "batt"]):
            print("WARNING: not on AC power", file=sys.stderr)
        existing = new_webkit(procs, set())
        if existing:  # they'd be in every run's baseline: reused helpers would vanish from memory totals
            problems.append("%d WebKit processes already running (pids %s): quit their apps" % (len(existing), sorted(existing)))
    if problems:
        print("Preflight:\n  " + "\n  ".join(problems), file=sys.stderr)
        if not args.force:
            sys.exit("refusing to run (use --force to override)")


def resolve_app(spec):
    name, _, path = spec.partition("=")
    if not path:
        sys.exit("--app must be name=path, got %r" % spec)
    path = os.path.abspath(path.rstrip("/"))
    binary = path
    if path.endswith(".app"):
        with open(os.path.join(path, "Contents", "Info.plist"), "rb") as f:
            binary = os.path.join(path, "Contents", "MacOS", plistlib.load(f)["CFBundleExecutable"])
    if not os.access(binary, os.X_OK):
        sys.exit("not executable: %s" % binary)
    return {"name": name, "path": path, "bin": binary}


# ---- orchestration ----
def bench(args):
    apps = [resolve_app(s) for s in args.app]
    if len({a["name"] for a in apps}) != len(apps):
        sys.exit("--app names must be unique")
    phases = [p for p in args.phases.split(",") if p]
    for p in phases:
        if p not in PHASE_CORPORA:
            sys.exit("unknown phase %r" % p)
    if "cold" in phases and not MAC:
        sys.exit("cold needs macOS (sudo purge)")
    corpora = [c for c in args.corpus.split(",") if c]
    preflight(args, apps)
    if "cold" in phases:
        subprocess.run(["sudo", "-v"], check=True)  # ask for the password once, up front

    ctx = argparse.Namespace(args=args, wrap=shlex.split(args.wrap or ""),
                             raw=os.path.join(os.path.abspath(args.out), "raw", time.strftime("%Y%m%d-%H%M%S")))
    os.makedirs(ctx.raw)
    meta = machine_info(args)
    meta["apps"] = apps
    with open(os.path.join(ctx.raw, "meta.json"), "w") as f:
        json.dump(meta, f, indent=1)
    def emit(name, rec):
        with open(os.path.join(ctx.raw, name), "a") as f:
            f.write(json.dumps(rec) + "\n")

    block = 0
    for phase in phases:
        if phase == "size":
            for a in apps:
                kb = int(sh(["du", "-sk", a["path"]]).split()[0])
                emit("runs.jsonl", {"app": a["name"], "phase": "size", "corpus": "-", "run": 0,
                              "block": None, "metrics": {"size_mb": round(kb / 1024, 2)}, "failure": None})
            continue
        allowed = PHASE_CORPORA[phase]
        n = COLD_RUNS if phase == "cold" else args.runs
        for corpus in corpora:
            if allowed is not None and corpus not in allowed:
                continue
            cpath = os.path.join(os.path.abspath(args.corpus_dir), corpus + ".md")
            if not os.path.exists(cpath):
                print("WARNING: missing corpus %s (runs will fail)" % cpath, file=sys.stderr)
            order = apps[block % len(apps):] + apps[:block % len(apps)]  # rotate first app per block
            t_before, warn_before = therm()
            print("[%s/%s] %d runs x %s" % (phase, corpus, n, " ".join(a["name"] for a in order)))
            for i in range(n):
                for a in order:
                    rec = run_once(ctx, a, phase, corpus, cpath, i, block)
                    emit("runs.jsonl", rec)
                    if rec.get("fatal"):
                        summarize(ctx.raw, args.out)
                        sys.exit("stopping: %s" % rec["failure"])
                    m = {k: statistics.median(v) if isinstance(v, list) else v for k, v in rec["metrics"].items()}
                    print("  %s #%d %s" % (a["name"], i, rec["failure"] and "FAIL: " + rec["failure"] or m))
            t_after, warn_after = therm()
            emit("blocks.jsonl", {"block": block, "phase": phase, "corpus": corpus, "therm_before": t_before,
                            "therm_after": t_after, "thermal_warning": warn_before or warn_after})
            block += 1
    summarize(ctx.raw, args.out)


# ---- summary ----
def read_jsonl(raw, name):
    path = os.path.join(raw, name)
    if not os.path.exists(path):  # e.g. blocks.jsonl when only `size` ran
        return []
    with open(path) as f:
        lines = f.read().split("\n")
    if lines[-1].strip():  # torn final record (interrupted mid-append): skip it, keep the rest
        print("WARNING: %s: incomplete last record ignored" % name, file=sys.stderr)
    return [json.loads(l) for l in lines[:-1] if l.strip()]


def summarize(raw, out=None):
    raw = os.path.abspath(raw)
    out = os.path.abspath(out or os.path.join(raw, "..", ".."))
    with open(os.path.join(raw, "meta.json")) as f:
        meta = json.load(f)
    runs, blocks = read_jsonl(raw, "runs.jsonl"), read_jsonl(raw, "blocks.jsonl")
    # valid = blocks that completed (have a record) without a thermal warning; runs in other blocks
    # (hot, or interrupted before the block record) are excluded
    valid = {b["block"] for b in blocks if not b["thermal_warning"]}
    apps = [a["name"] for a in meta["apps"]]
    corpora = list(dict.fromkeys(r["corpus"] for r in runs))

    rows = []
    for phase, metric in METRICS:
        for corpus in corpora:
            for app in apps:
                rs = [r for r in runs if (r["phase"], r["corpus"], r["app"]) == (phase, corpus, app)]
                if not rs:
                    continue
                vals, nok, nfail, nhot = [], 0, 0, 0
                for r in rs:
                    if r["failure"]:
                        nfail += 1
                    elif r.get("block") is not None and r["block"] not in valid:
                        nhot += 1
                    elif metric in r["metrics"]:
                        v = r["metrics"][metric]
                        vals.extend(v if isinstance(v, list) else [v])
                        nok += 1
                if not vals and not nfail and not nhot:
                    continue
                rows.append({"phase": phase, "corpus": corpus, "metric": metric, "app": app,
                             "runs": nok, "samples": len(vals), "failed": nfail, "excluded": nhot,
                             "median": round(float(statistics.median(vals)), 2) if vals else "",
                             "p95": round(float(pct(vals, 95)), 2) if vals else ""})
    failures = ["- %s %s %s #%d: %s" % (r["phase"], r["corpus"], r["app"], r["run"], r["failure"])
                for r in runs if r["failure"]]

    with open(os.path.join(out, "summary.csv"), "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]) if rows else ["phase"])
        w.writeheader()
        w.writerows(rows)

    hz = meta["refresh_hz"]
    L = ["# Shrike benchmark: summary", "",
         "Raw data: `raw/%s` (regenerate: `harness/bench.py summarize <raw dir>`)." % os.path.basename(raw), "",
         "- Machine: %s; %s" % (meta.get("cpu"), meta.get("os")),
         "- Apps: " + ", ".join("%s = `%s`" % (a["name"], os.path.basename(a["path"])) for a in meta["apps"]),
         "- Warm runs per corpus: %s; cold: %d. Refresh rate **%s Hz** is the `--refresh-hz` parameter, "
         "not detected: a long frame is dt > %.1f ms (1.5x interval)." % (meta.get("runs"), COLD_RUNS, hz, 1500.0 / hz),
         "- Median and p95 (nearest rank; with few samples p95 is about the max). `runs` = successful runs; "
         "`samples` = values (typing latency pools every key of every run).", "",
         "**Caveats**", "",
         "- **In-app typing latency (`key_latency_ms`, key -> paint) is diagnostic only.** The probes differ "
         "(web: rAF + posted message; native: after `displayIfNeeded()`), so never compare apps on it. "
         "The deciding number is **end-to-end keystroke -> screen latency (Typometer)**, which is not automated here.",
         "- `coalesced_keys` = keys with no paint of their own (typed before the previous frame landed).",
         "- Scroll is programmatic (`scrollTop` / `scroll(_:)`), not trackpad gesture feel.",
         "- `excluded` = runs in blocks with a `pmset -g therm` warning, or in blocks that never completed "
         "(interrupted run)."]
    if meta.get("system") != "Darwin":
        L.append("- **Linux dev run: not comparable with macOS.** Memory is PSS (`smaps_rollup`) of the app tree "
                 "+ WebKitGTK processes, not `footprint`; launch times include the `--wrap` command (%s) "
                 "startup; rendering is software (Xvfb), so typing/scroll numbers are pessimistic." % meta.get("wrap"))
    if "power" in meta and "AC Power" not in meta["power"]:
        L.append("- **Not on AC power** during this run.")
    L += ["", "| Phase | Corpus | Metric | App | runs | samples | failed | excluded | median | p95 |",
          "|---|---|---|---|---:|---:|---:|---:|---:|---:|"]
    for r in rows:
        L.append("| %(phase)s | %(corpus)s | %(metric)s | %(app)s | %(runs)s | %(samples)s | %(failed)s "
                 "| %(excluded)s | %(median)s | %(p95)s |" % r)
    if failures:
        L += ["", "**Failures**", ""] + failures
    with open(os.path.join(out, "summary.md"), "w") as f:
        f.write("\n".join(L) + "\n")
    print("wrote %s/summary.md and summary.csv" % out)


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "summarize":
        p = argparse.ArgumentParser(prog="bench.py summarize")
        p.add_argument("raw", help="results/raw/<timestamp>")
        p.add_argument("--out", help="where summary.md/csv go (default: <raw>/../..)")
        a = p.parse_args(sys.argv[2:])
        return summarize(a.raw, a.out)
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--app", action="append", required=True, help="name=path (.app on macOS, binary on Linux)")
    p.add_argument("--phases", default="launch,typing,scroll,size",
                   help="also: cold (macOS: sudo purge before each of %d runs)" % COLD_RUNS)
    p.add_argument("--runs", type=int, default=20, help="warm runs per app per corpus")
    p.add_argument("--corpus", default="small,medium,large")
    p.add_argument("--corpus-dir", default=os.path.join(HERE, "..", "corpus"))
    p.add_argument("--out", default=os.path.join(HERE, "..", "results"))
    p.add_argument("--timeout", type=float, default=120, help="per-run timeout, s")
    p.add_argument("--autotype", type=int, default=500, help="BENCH_AUTOTYPE for typing runs")
    p.add_argument("--refresh-hz", type=float, default=120 if MAC else 60)
    p.add_argument("--wrap", help='command prefix, e.g. "xvfb-run -a" for headless Linux')
    p.add_argument("--force", action="store_true", help="run despite preflight problems")
    args = p.parse_args()
    sys.stdout.reconfigure(line_buffering=True)  # live progress even when piped to a file
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))  # so run_once's finally kills the tree
    bench(args)


if __name__ == "__main__":
    main()
