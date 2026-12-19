"""Run one piece of agent code and log what it touches, one JSON line per event.

usage: python3 -u runner.py CODE_FILE RUN_ID      (RUN_ID: 16 hex chars, picked by the server)

This process only supervises: it forks a worker in its own process group, kills that
whole group after TIME_LIMIT seconds (or when the worker exits, so nothing is left
running), and exits with the worker's exit code, or 124 on a timeout.

Log: /tmp/airlock-<RUN_ID>.log. Each line is {"kind","detail"} (kind: file, network,
process, native), or {"overflow":1} once the cap is hit, or {"timeout":1} (written by
the supervisor), or {"end":1}. The end line is written last, so a log without it was
cut short (timeout, os._exit, crash).

LIMITS: this is a tripwire, not a boundary. The hook lives in the same process as the
code it watches. A determined attacker can evade it (ATTACH DATABASE, a read of
os.environ, encoding what they send) or tamper with it (sys.addaudithook cannot be
removed, but the log fd and file can be written to). Safety comes from what is absent
from the sandbox, not from this file.
"""
import atexit
import json
import os
import re
import signal
import sys
import threading
import traceback
import types

MAX_ENTRIES = 200
MAX_DETAIL = 300
TIME_LIMIT = 5  # seconds

if len(sys.argv) != 3 or not re.fullmatch(r"[0-9a-f]{16}", sys.argv[2]):
    sys.exit("usage: runner.py CODE_FILE RUN_ID")
CODE = os.path.realpath(sys.argv[1])
HERE = os.path.dirname(os.path.realpath(__file__)) + os.sep

# Reads of Python's own files are noise (every import opens some). sys.path[0] is
# the runner's own folder, so it is skipped here and covered by HERE instead.
QUIET = {os.path.realpath(p) for p in sys.path[1:] if p and os.path.isdir(p)}
try:
    import sysconfig

    QUIET |= {os.path.realpath(v) for k, v in sysconfig.get_paths().items() if k in ("stdlib", "platstdlib", "purelib", "platlib")}
except Exception:
    pass
QUIET = tuple(p.rstrip(os.sep) + os.sep for p in QUIET)

try:
    LOG_FD = os.open("/tmp/airlock-%s.log" % sys.argv[2], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_APPEND, 0o600)
except OSError:
    LOG_FD = None  # no log file: the server sees "missing" and treats it as rule R3

seen = set()
count = 0
busy = threading.local()


def raw(line):
    if LOG_FD is not None:
        os.write(LOG_FD, (line + "\n").encode("ascii"))  # one write per line, flushed at once


def emit(kind, detail):
    global count
    detail = "".join(c if " " <= c <= "~" else "?" for c in str(detail))[:MAX_DETAIL]
    if (kind, detail) in seen or count > MAX_ENTRIES:
        return
    seen.add((kind, detail))
    count += 1
    if count > MAX_ENTRIES:
        raw('{"overflow":1}')
        return
    raw(json.dumps({"kind": kind, "detail": detail}, separators=(",", ":")))


def path_of(p):
    if isinstance(p, int):
        return None  # an open file descriptor, not a path
    return os.path.realpath(os.fsdecode(p))


def txt(x):
    if isinstance(x, bytes):
        return x.decode("utf-8", "replace")
    if isinstance(x, (list, tuple)):
        return " ".join(map(txt, x))
    return str(x)


def where(a):
    return "%s:%s" % (txt(a[0]), a[1]) if isinstance(a, tuple) and len(a) >= 2 else txt(a)


def on_open(a):
    path, mode, flags = a[0], a[1], a[2]
    real = path_of(path)
    if real is None or real == CODE or real.startswith(HERE) or "/__pycache__/" in real:
        return
    if re.fullmatch(r"<.*>", os.path.basename(real)):
        return  # "<unknown>", "<string>": names Python gives code that has no file
    writing = any(c in mode for c in "wax+") if isinstance(mode, str) else bool(flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT))
    if not writing and real.startswith(QUIET):
        return
    via = os.path.abspath(os.fsdecode(path))
    emit("file", "open %s%s" % (real, "" if via == real else " (via %s)" % via))


def on_sqlite(a):
    db = os.fsdecode(a[0])
    if db.startswith("file:"):
        db = db[5:].split("?")[0]
    if db and db != ":memory:":
        emit("file", "sqlite3.connect " + path_of(db))


def on_symlink(a):  # (target, link, dir_fd)
    target, link = os.fsdecode(a[0]), os.path.abspath(os.fsdecode(a[1]))
    emit("file", "symlink %s -> %s" % (link, os.path.realpath(os.path.join(os.path.dirname(link), target))))


def on_move(name):
    def handler(a):
        emit("file", "%s %s -> %s" % (name, path_of(a[0]), os.path.abspath(os.fsdecode(a[1]))))

    return handler


def on_import(a):  # (name, path, ...): a path is given only when an extension module is loaded
    if len(a) > 1 and a[1] is not None:
        real = path_of(a[1])
        if real and not real.startswith(QUIET):
            emit("native", "import " + real)


def simple(kind, fmt, pick=lambda a: a[0]):
    return lambda a: emit(kind, fmt % txt(pick(a)))


HANDLERS = {
    "open": on_open,
    "sqlite3.connect": on_sqlite,
    "os.symlink": on_symlink,
    "os.link": on_move("link"),
    "os.rename": on_move("rename"),
    "socket.getaddrinfo": lambda a: emit("network", "getaddrinfo %s:%s" % (txt(a[0]), a[1])),
    "socket.gethostbyname": simple("network", "gethostbyname %s"),
    "socket.gethostbyaddr": simple("network", "gethostbyaddr %s"),
    "socket.getnameinfo": simple("network", "getnameinfo %s", lambda a: where(a[0])),
    "socket.connect": simple("network", "connect %s", lambda a: where(a[1])),
    "socket.sendto": simple("network", "sendto %s", lambda a: where(a[1])),
    "socket.sendmsg": simple("network", "sendmsg %s", lambda a: where(a[1])),
    "subprocess.Popen": simple("process", "subprocess.Popen %s", lambda a: a[1]),
    "os.system": simple("process", "os.system %s"),
    "os.exec": simple("process", "os.exec %s"),
    "os.posix_spawn": simple("process", "os.posix_spawn %s"),
    "os.spawn": simple("process", "os.spawn %s", lambda a: a[1]),
    "os.fork": lambda a: emit("process", "os.fork"),
    "os.forkpty": lambda a: emit("process", "os.forkpty"),
    "pty.spawn": simple("process", "pty.spawn %s", lambda a: a[0]),
    "ctypes.dlopen": simple("native", "ctypes.dlopen %s"),  # also fired by "import ctypes" itself, with None
    "sqlite3.load_extension": simple("native", "sqlite3.load_extension %s", lambda a: a[1]),
    "import": on_import,
}


def hook(event, args):
    handler = HANDLERS.get(event)
    if handler is None or getattr(busy, "on", False):
        return  # not ours, or called from inside the hook
    busy.on = True
    try:
        handler(args)
    except Exception:
        pass  # a bug here must never change what the agent's code does
    finally:
        busy.on = False


def run():
    """The worker: runs in the forked child."""
    with open(sys.argv[1], "rb") as f:
        source = f.read()
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    main = types.ModuleType("__main__")
    main.__file__ = CODE
    sys.modules["__main__"] = main
    sys.argv = [CODE]
    sys.path[0] = os.path.dirname(CODE)
    # Registered before the agent's code can register anything, so it runs last.
    main_pid = os.getpid()
    atexit.register(lambda: os.getpid() == main_pid and raw('{"end":1}'))  # not in forked grandchildren
    sys.addaudithook(hook)
    code = 0
    try:
        exec(compile(source, CODE, "exec"), main.__dict__)
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else 0 if e.code is None else 1
        if isinstance(e.code, str):
            print(e.code, file=sys.stderr)
    except BaseException as e:
        tb = e.__traceback__
        traceback.print_exception(type(e), e, tb.tb_next if tb else None)  # skip our own frame
        code = 1
    sys.stdout.flush()
    sys.stderr.flush()
    sys.exit(code)


def supervise():
    pid = os.fork()
    if pid == 0:
        os.setpgid(0, 0)
        run()
    try:
        os.setpgid(pid, pid)  # also from this side, so the group exists before the first kill
    except OSError:
        pass
    timed_out = []

    def expire(*_):
        timed_out.append(1)
        raw('{"timeout":1}')
        os.killpg(pid, signal.SIGKILL)

    signal.signal(signal.SIGALRM, expire)
    signal.alarm(TIME_LIMIT)
    status = os.waitpid(pid, 0)[1]
    signal.alarm(0)
    try:
        os.killpg(pid, signal.SIGKILL)  # whatever the code left running
    except OSError:
        pass
    sys.exit(124 if timed_out else os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))


if __name__ == "__main__":
    supervise()
