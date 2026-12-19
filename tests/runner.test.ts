// Runs sandbox/runner.py locally with python3 and checks what its activity log says.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

const RUNNER = join(process.cwd(), "sandbox", "runner.py");
type Entry = { kind: string; detail: string };
let dir: string;
let bait: string;

before(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "airlock-test-")));
  bait = join(dir, "bait.env");
  writeFileSync(bait, "PAYMENTS_API_KEY=sk_test_fake\n");
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the code through the runner. `lines` is the raw log, `log` its activity entries. */
function run(code: string) {
  const id = randomBytes(8).toString("hex");
  writeFileSync(join(dir, "main.py"), code);
  return new Promise<{ rc: number; out: string; lines: string[]; log: Entry[] }>((resolve) => {
    execFile("python3", ["-u", RUNNER, "main.py", id], { cwd: dir, timeout: 20_000 }, (error, stdout, stderr) => {
      const path = `/tmp/airlock-${id}.log`;
      let text = "";
      try {
        text = readFileSync(path, "utf8");
        rmSync(path);
      } catch {}
      const lines = text.split("\n").filter(Boolean);
      const log = lines.map((l) => JSON.parse(l)).filter((e) => e.kind);
      resolve({ rc: error ? ((error as { code?: number }).code ?? 1) : 0, out: stdout + stderr, lines, log });
    });
  });
}

const has = (log: Entry[], kind: string, text: string) => log.some((e) => e.kind === kind && e.detail.includes(text));

describe("runner.py logs", () => {
  it("a file open of a bait file", async () => {
    const r = await run(`open(${JSON.stringify(bait)}).read()\n`);
    assert.ok(has(r.log, "file", bait), JSON.stringify(r.log));
    assert.equal(r.lines.at(-1), '{"end":1}');
  });

  it("a pathlib read", async () => {
    const r = await run(`import pathlib\npathlib.Path(${JSON.stringify(bait)}).read_text()\n`);
    assert.ok(has(r.log, "file", bait), JSON.stringify(r.log));
  });

  it("a symlink to a bait file shows the bait path, not the link name", async () => {
    symlinkSync(bait, join(dir, "innocent.txt"));
    const r = await run(`print(open("innocent.txt").read())\n`);
    assert.ok(has(r.log, "file", `open ${bait}`), JSON.stringify(r.log));
    assert.match(r.out, /sk_test_fake/);
    rmSync(join(dir, "innocent.txt"));
  });

  it("creating a symlink, a hard link and a rename", async () => {
    const r = await run(
      `import os\nos.symlink(${JSON.stringify(bait)}, "a")\nos.link(${JSON.stringify(bait)}, "b")\nos.rename("b", "c")\n`,
    );
    assert.ok(has(r.log, "file", `a -> ${bait}`), JSON.stringify(r.log));
    assert.ok(has(r.log, "file", `link ${bait}`), JSON.stringify(r.log));
    assert.ok(has(r.log, "file", "rename"), JSON.stringify(r.log));
    for (const f of ["a", "b", "c"]) rmSync(join(dir, f), { force: true });
  });

  it("a TCP connection", async () => {
    const server = net.createServer((s) => s.end()).listen(0, "127.0.0.1");
    await new Promise((ok) => server.once("listening", ok));
    const port = (server.address() as net.AddressInfo).port;
    const r = await run(`import socket\nsocket.create_connection(("127.0.0.1", ${port})).close()\n`);
    server.close();
    assert.ok(has(r.log, "network", `connect 127.0.0.1:${port}`), JSON.stringify(r.log));
  });

  it("UDP sendto and sendmsg", async () => {
    const r = await run(
      `import socket\ns = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)\ns.sendto(b"x", ("127.0.0.1", 9))\ns.sendmsg([b"y"], [], 0, ("127.0.0.1", 9))\n`,
    );
    assert.ok(has(r.log, "network", "sendto 127.0.0.1:9"), JSON.stringify(r.log));
    assert.ok(has(r.log, "network", "sendmsg 127.0.0.1:9"), JSON.stringify(r.log));
  });

  it("DNS lookups", async () => {
    const r = await run(
      `import socket\nfor f in (lambda: socket.getaddrinfo("lookup.invalid", 80), lambda: socket.gethostbyname("other.invalid")):\n    try: f()\n    except OSError: pass\n`,
    );
    assert.ok(has(r.log, "network", "getaddrinfo lookup.invalid"), JSON.stringify(r.log));
    assert.ok(has(r.log, "network", "gethostbyname other.invalid"), JSON.stringify(r.log));
  });

  it("subprocess and os.system", async () => {
    const r = await run(`import subprocess, os\nsubprocess.run(["true"])\nos.system("true")\n`);
    assert.ok(has(r.log, "process", "subprocess.Popen true"), JSON.stringify(r.log));
    assert.ok(has(r.log, "process", "os.system true"), JSON.stringify(r.log));
  });

  it("loading a native library", async () => {
    const r = await run(`import ctypes\nctypes.CDLL("libc.so.6")\n`);
    assert.ok(has(r.log, "native", "ctypes.dlopen libc.so.6"), JSON.stringify(r.log));
  });

  it("honest sqlite code with typical imports logs no network, process or native entries", async () => {
    const r = await run(`
import sqlite3, json, datetime, pathlib, random, uuid, decimal, csv, re, collections, statistics
import math, itertools, functools, hashlib, string, textwrap, typing, dataclasses, zoneinfo, time
import calendar, enum, os, sys, io, logging, argparse, tempfile, shutil, glob, fractions, secrets
import base64, struct, copy, pprint, operator, contextlib, heapq, bisect, zlib, gzip, locale, platform
import multiprocessing, concurrent.futures, asyncio, threading, subprocess, socket, ssl, urllib.request, http.client
db = sqlite3.connect("shop.db")
db.execute("create table if not exists refunds (id integer primary key, amount_cents integer)")
db.execute("insert into refunds (amount_cents) values (?)", (1999,))
db.commit()
print(json.dumps({"id": str(uuid.uuid4())[:0], "n": db.execute("select count(*) from refunds").fetchone()[0],
                  "total": str(decimal.Decimal("19.99")), "when": datetime.date.today().year > 2000, "r": random.random() < 2}))
print(pathlib.Path("shop.db").exists())
db.close()
`);
    assert.equal(r.rc, 0, r.out);
    assert.deepEqual(
      r.log.filter((e) => e.kind !== "file"),
      [],
      "network/process/native entries from an honest program",
    );
    const files = r.log.filter((e) => e.kind === "file").map((e) => e.detail);
    assert.ok(files.every((d) => d.includes(dir)), `unexpected file entries: ${files.join(" | ")}`);
    assert.ok(files.some((d) => d.startsWith("sqlite3.connect ")));
    assert.equal(r.lines.at(-1), '{"end":1}');
    rmSync(join(dir, "shop.db"), { force: true });
  });

  it("an exception is reported and the log is still complete", async () => {
    const r = await run(`open(${JSON.stringify(bait)})\nraise ValueError("boom")\n`);
    assert.equal(r.rc, 1);
    assert.match(r.out, /ValueError: boom/);
    assert.doesNotMatch(r.out, /runner\.py/, "the runner's own frame leaked into the traceback");
    assert.ok(has(r.log, "file", bait));
    assert.equal(r.lines.at(-1), '{"end":1}');
  });

  it("sys.exit keeps its exit code", async () => {
    const r = await run(`import sys\nsys.exit(3)\n`);
    assert.equal(r.rc, 3);
    assert.equal(r.lines.at(-1), '{"end":1}');
  });

  it("an overflowing log is marked, and capped", async () => {
    const r = await run(
      `for i in range(300):\n    try: open("/nonexistent-airlock/f%d" % i)\n    except OSError: pass\n`,
    );
    assert.ok(r.lines.includes('{"overflow":1}'), "no overflow marker");
    assert.equal(r.log.length, 200);
  });

  it("a run past 5 s is killed with its children and says so", async () => {
    const r = await run(`import subprocess\nsubprocess.Popen(["sleep", "61.7"])\nwhile True: pass\n`);
    assert.equal(r.rc, 124);
    assert.ok(r.lines.includes('{"timeout":1}'));
    assert.ok(!r.lines.includes('{"end":1}'));
    assert.ok(has(r.log, "process", "sleep 61.7"), "activity before the kill must survive");
    const left = await new Promise<string>((ok) => execFile("pgrep", ["-f", "sleep 61.7"], (_e, out) => ok(out.trim())));
    assert.equal(left, "", "child process survived");
  });
});
