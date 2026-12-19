// Tests for how sandbox/watch.py reads an strace log. The rest of it needs root and strace: npm run spike.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const READ = `
import json, sys, tempfile
sys.path.insert(0, sys.argv[1])
import watch
with tempfile.NamedTemporaryFile("w") as f:
    f.write(sys.stdin.read()); f.flush()
    print(json.dumps(list(watch.seen_by_strace(f.name))))
`;
const START = `10 execve("/usr/bin/python3", ["python3", "runner.py"], 0x7ffd /* 9 vars */) = 0
10 openat(AT_FDCWD</home/daytona/work>, "/etc/ld.so.cache", O_RDONLY|O_CLOEXEC) = 3</etc/ld.so.cache>
10 clone(child_stack=NULL, flags=CLONE_CHILD_SETTID|SIGCHLD) = 11
`;
const END = "11 +++ exited with 0 +++\n10 +++ exited with 0 +++\n";
const read = (lines: string, end = END): unknown[] =>
  JSON.parse(execFileSync("python3", ["-c", READ, join(import.meta.dirname, "../sandbox")], { input: START + lines + end, encoding: "utf8" }));

test("an ordinary run has nothing to report", () => {
  assert.deepEqual(read(`11 clone(child_stack=0x7f, flags=CLONE_VM|CLONE_THREAD) = 12\n11 openat(AT_FDCWD</w>, "nope", O_RDONLY) = -1 ENOENT (No such file or directory)\n`), [true]);
});
test("the real file is reported, whatever name the code used", () => {
  assert.deepEqual(read(`11 openat(AT_FDCWD</home/daytona/work>, "notes.txt", O_RDONLY) = 3</home/daytona/.env>\n`), [["file", "open /home/daytona/.env"], true]);
});
test("a call strace had to split over two lines still counts", () => {
  assert.deepEqual(read(`11 openat(AT_FDCWD</w>, "x", O_RDONLY <unfinished ...>\n12 <... openat resumed>) = 3</home/daytona/.env>\n`)[0], ["file", "open /home/daytona/.env"]);
});
test("a file name cannot pass for another result", () => {
  const [entry] = read(`11 openat(AT_FDCWD</w>, "a) = 3</usr/lib/x>", O_RDONLY) = 4</home/daytona/.env>\n`);
  assert.deepEqual(entry, ["file", "open /home/daytona/.env"]);
});
test("started programs, refused sockets and refused tricks are reported", () => {
  assert.deepEqual(read(`11 clone(child_stack=NULL, flags=SIGCHLD) = 12
12 execve("/bin/sh", ["sh", "-c", "id"], 0x7ffc /* 9 vars */) = 0
12 socket(AF_INET6, SOCK_STREAM|SOCK_CLOEXEC, IPPROTO_IP) = -1 EACCES (Permission denied) (INJECTED)
12 socket(AF_UNIX, SOCK_STREAM, 0) = -1 EACCES (Permission denied) (INJECTED)
12 seccomp(SECCOMP_SET_MODE_FILTER, 0, NULL) = -1 EPERM (Operation not permitted) (INJECTED)
`), [["process", "started another process"], ["process", 'exec "/bin/sh", ["sh", "-c", "id"]'], ["network", "refused a TCP connection (AF_INET6)"], ["process", "refused seccomp"], true]);
});
test("a log cut short is not complete", () => {
  assert.deepEqual(read("", ""), [false]);
});
