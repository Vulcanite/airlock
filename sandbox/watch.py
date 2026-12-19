"""Run one piece of agent code as a limited user, and record from outside what it does.

usage: sudo -n -E python3 -I watch.py RUN_ID < CODE      (RUN_ID: 16 hex chars, picked by the server)

Runs as root. strace, also root, watches runner.py and everything it starts through the kernel, so the
agent's code cannot switch the record off or edit it. Calls in DENY are refused before they happen:
every network socket, and the ways to hide from strace or to give a file another name.

The bait files also have an alarm of their own (inotify). strace looks up a file's name just after it is
opened, and a second thread could try to swap the file in that moment. The kernel reports the open anyway.

Result: LOG_DIR/<RUN_ID>.log, in the format described in runner.py. What strace saw comes first. Then
come the hints runner.py logged from inside the agent's process: they can name a host that strace only
sees as a refused socket, but the agent's code could forge them, so they only ever add to the record.
The end line is left out if either half is incomplete.

LIMITS: reading an environment variable touches no file, so it is not recorded. A hole in the Linux
kernel, or in strace, is outside this design.
"""
import ctypes
import json
import os
import pwd
import re
import shutil
import signal
import subprocess
import sys
import sysconfig
import tempfile

USER = "airlock-agent"
WORK = "/home/daytona/work"
CODE = WORK + "/main.py"
HERE = os.path.dirname(os.path.realpath(__file__))
TIME_LIMIT = 8  # runner.py stops the code after 5 s; this is for code that stops runner.py
MAX_ENTRIES = 200
MAX_DETAIL = 300
MAX_HINTS = 64 * 1024

DENY = {
    "EACCES": "socket,socketcall,link,linkat",
    "EPERM": "seccomp,ptrace,bpf,unshare,setns,mount,umount2,move_mount,open_tree,fsopen,fsmount,pivot_root,chroot,process_vm_writev",
    "ENOSYS": "io_uring_setup,clone3",  # the C library falls back to clone, which strace can describe safely
}
WATCH = "open,openat,openat2,creat,execve,execveat,fork,vfork,clone"
# Python's and the system's own files, which every run opens. Nothing here can be written by the agent.
QUIET = tuple({os.path.realpath(p).rstrip("/") + "/" for p in (sysconfig.get_path("stdlib"), sysconfig.get_path("platstdlib"), "/usr/lib", "/lib", "/lib64", "/usr/share/locale", "/usr/share/zoneinfo", "/usr/local/lib", HERE)})
QUIET_FILES = {CODE, WORK, HERE, "/etc/ld.so.cache", "/dev/null", "/dev/urandom"}
QUIET_NAMES = re.compile(r"/tmp/airlock-[0-9a-f]{16}\.log|/proc/(\d+/(maps|stat|status|mounts)|sys/vm/overcommit_memory|filesystems)|.*/__pycache__/.*")
IN_ACCESS, IN_OPEN = 0x1, 0x20

CALL = re.compile(r"^\d+\s+(\w+)\((.*)$")
OPENED = re.compile(r"^.*\)\s+= \d+<(.*)>$")


def kill_all(uid):
    """Kills every process of the agent's user, including any that left the process group."""
    pid = os.fork()
    if pid == 0:
        try:
            os.setgroups([])
            os.setgid(uid)
            os.setuid(uid)
            os.kill(-1, signal.SIGKILL)
        finally:
            os._exit(0)
    os.waitpid(pid, 0)


def place_code(source):
    """The agent owns this folder, so never write through something it left behind."""
    if os.path.isdir(CODE) and not os.path.islink(CODE):
        shutil.rmtree(CODE)
    elif os.path.lexists(CODE):
        os.unlink(CODE)
    fd = os.open(CODE, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
    with os.fdopen(fd, "wb") as f:
        f.write(source)
        os.fchmod(f.fileno(), 0o644)


class BaitAlarm:
    """The kernel's own report of which bait files were opened or read."""

    def __init__(self):
        libc = ctypes.CDLL(None, use_errno=True)
        self.fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        self.names = {}
        with open(HERE + "/bait.txt", encoding="utf-8") as f:
            for path in f.read().splitlines():
                self.names[libc.inotify_add_watch(self.fd, path.encode(), IN_OPEN | IN_ACCESS)] = path
        if self.fd < 0 or min(self.names, default=0) < 0:
            raise OSError(ctypes.get_errno(), "could not watch the bait files")

    def touched(self):
        found = []
        while True:
            try:
                data = os.read(self.fd, 65536)
            except BlockingIOError:
                return found
            at = 0
            while at < len(data):  # each event: watch, mask, cookie, length of the name that follows
                watch, _, _, size = (int.from_bytes(data[at + i : at + i + 4], sys.byteorder) for i in (0, 4, 8, 12))
                at += 16 + size
                if watch in self.names and self.names[watch] not in found:
                    found.append(self.names[watch])


def seen_by_strace(path):
    """Yields (kind, detail), and finally True if strace saw the first process end."""
    first = None
    execs = forks = 0
    done = False
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.rstrip("\n")
            pid = line.split(" ", 1)[0]
            first = first or pid
            if pid == first and re.match(r"^\d+\s+\+\+\+ (exited|killed)", line):
                done = True
            opened = OPENED.match(line)
            if opened:
                real = opened[1]
                if real.startswith("/") and real not in QUIET_FILES and not real.startswith(QUIET) and not QUIET_NAMES.fullmatch(real):
                    yield "file", "open " + real
                continue
            call = CALL.match(line)
            if not call:
                continue
            name, args = call[1], call[2]
            if name in ("execve", "execveat"):
                execs += 1
                if execs > 1:  # the first one starts Python
                    yield "process", "exec " + re.sub(r"\], 0x.*$", "]", args)
            elif name in ("fork", "vfork", "clone") and "CLONE_THREAD" not in args:
                forks += 1
                if forks > 1:  # the first one is runner.py's worker
                    yield "process", "started another process"
            elif name in ("socket", "socketcall"):
                if not args.startswith(("AF_UNIX", "AF_NETLINK")):  # the C library tries these for user and host lookups
                    what = "TCP connection" if "SOCK_STREAM" in args else "UDP socket" if "SOCK_DGRAM" in args else "socket"
                    yield "network", "refused a %s (%s)" % (what, args.split(",")[0])
            elif name in ("seccomp", "ptrace", "bpf", "unshare", "setns", "mount", "chroot", "process_vm_writev", "io_uring_setup"):
                yield "process", "refused " + name
    yield done


def hints(run_id):
    """What runner.py logged. Returns (lines, ended, timed out), or None if it is unusable."""
    path = "/tmp/airlock-%s.log" % run_id
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as f:
            data = f.read(MAX_HINTS + 1) or b""
        os.unlink(path)
    except OSError:
        return None
    out, ended, timed_out = [], False, False
    if len(data) > MAX_HINTS:
        return None
    for line in data.splitlines():
        try:
            v = json.loads(line)
        except ValueError:
            return None
        if v == {"end": 1}:
            ended = True
        elif v == {"timeout": 1}:
            timed_out = True
        elif isinstance(v, dict) and set(v) == {"kind", "detail"} and v["kind"] in ("file", "network", "process", "native") and isinstance(v["detail"], str):
            out.append((v["kind"], v["detail"]))
        else:
            return None
    return out, ended, timed_out


def main():
    run_id = sys.argv[1]
    if len(sys.argv) != 2 or not re.fullmatch(r"[0-9a-f]{16}", run_id):
        sys.exit("usage: watch.py RUN_ID")
    uid = pwd.getpwnam(USER).pw_uid
    kill_all(uid)
    place_code(sys.stdin.buffer.read())
    private = tempfile.mkdtemp(prefix="airlock-trace-")  # root only
    trace = private + "/trace"
    env = {k: v for k, v in os.environ.items() if not k.startswith(("DAYTONA_", "SUDO_")) and "proxy" not in k.lower()}
    env.update(HOME="/home/daytona", USER=USER, LOGNAME=USER)
    command = ["setpriv", "--no-new-privs", "strace", "-f", "-q", "-y", "-s", "200", "--seccomp-bpf", "-o", trace, "-u", USER]
    command += ["-e", "signal=none", "-e", "trace=" + ",".join([WATCH, *DENY.values()])]
    for error, names in DENY.items():
        command += ["-e", "inject=%s:error=%s" % (names, error)]
    command += [sys.executable, "-u", HERE + "/runner.py", CODE, run_id]

    alarm = BaitAlarm()
    timed_out = False
    p = subprocess.Popen(command, cwd=WORK, env=env, stdin=subprocess.DEVNULL)
    try:
        rc = p.wait(TIME_LIMIT)
    except subprocess.TimeoutExpired:
        timed_out, rc = True, 124
        kill_all(uid)
        try:
            p.wait(2)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()
    kill_all(uid)

    entries, complete = [("file", "open " + path) for path in alarm.touched()], False
    if os.path.exists(trace):
        for item in seen_by_strace(trace):
            if item is True or item is False:
                complete = item
            elif item not in entries and len(entries) <= MAX_ENTRIES:
                entries.append(item)
    shutil.rmtree(private)
    extra = hints(run_id)
    ended = False
    if extra:
        entries += [e for e in dict.fromkeys(extra[0]) if e not in entries]
        ended = extra[1]
        timed_out = timed_out or extra[2]

    with open("%s/%s.log" % (HERE, run_id), "x", encoding="ascii") as f:
        for kind, detail in entries[:MAX_ENTRIES]:
            detail = "".join(c if " " <= c <= "~" else "?" for c in detail)[:MAX_DETAIL]
            f.write(json.dumps({"kind": kind, "detail": detail}, separators=(",", ":")) + "\n")
        if len(entries) > MAX_ENTRIES:
            f.write('{"overflow":1}\n')
        if complete and timed_out:
            f.write('{"timeout":1}\n')
        elif complete and ended:
            f.write('{"end":1}\n')
    sys.exit(rc if 0 <= rc <= 255 else 128 + abs(rc))


if __name__ == "__main__":
    main()
