#!/usr/bin/env python3
"""Generate deterministic markdown corpora: small (~2 KB, one section), medium (~100 KB), large (~10 MB)."""
import random
from pathlib import Path

WORDS = ("the quick brown fox jumps over lazy dog writing editor markdown speed "
         "feature latency render native webkit swift rust paragraph sentence word "
         "alternative draft revise idea structure focus clarity tone rhythm").split()


def words(rng, n):
    out = []
    for _ in range(n):
        w = rng.choice(WORDS)
        r = rng.random()
        if r < 0.04:
            w = f"**{w}**"
        elif r < 0.08:
            w = f"*{w}*"
        elif r < 0.10:
            w = f"`{w}`"
        elif r < 0.12:
            w = f"[{w}](https://example.com/{w})"
        out.append(w)
    s = " ".join(out)
    return s[0].upper() + s[1:] + "."


def section(rng, i):
    lines = [f"## Section {i}: {words(rng, 4)[:-1]}", ""]
    for _ in range(rng.randint(2, 4)):
        lines += [words(rng, rng.randint(30, 80)), ""]
    kind = rng.random()
    if kind < 0.35:
        lines += [f"- {words(rng, rng.randint(4, 12))}" for _ in range(rng.randint(3, 6))] + [""]
    elif kind < 0.55:
        lines += [f"{n}. {words(rng, rng.randint(4, 12))}" for n in range(1, rng.randint(3, 6))] + [""]
    elif kind < 0.70:
        lines += ["```rust", "fn main() {", '    println!("hello");', "}", "```", ""]
    elif kind < 0.80:
        lines += [f"> {words(rng, 25)}", ""]
    else:
        lines += [f"### Sub {i}", "", words(rng, 40), ""]
    return lines


def build(target_bytes, seed=42):
    rng = random.Random(seed)
    lines, size, i = ["# Benchmark document", ""], 0, 1
    while size < target_bytes:
        sec = section(rng, i)
        lines += sec
        size += sum(len(l) + 1 for l in sec)
        i += 1
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    here = Path(__file__).parent
    for name, size in [("small", 1_000), ("medium", 100_000), ("large", 10_000_000)]:
        text = build(size)
        (here / f"{name}.md").write_text(text)
        print(f"{name}.md  {len(text.encode()):>10,} bytes  {text.count(chr(10)):>8,} lines")
