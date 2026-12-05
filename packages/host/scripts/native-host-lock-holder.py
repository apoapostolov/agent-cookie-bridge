#!/usr/bin/env python3
import argparse
import fcntl
import os
import sys
import time

parser = argparse.ArgumentParser()
parser.add_argument('--path', required=True)
parser.add_argument('--timeout-ms', type=int, default=10000)
args = parser.parse_args()

deadline = time.monotonic() + args.timeout_ms / 1000.0
fd = os.open(args.path, os.O_RDWR | os.O_CREAT, 0o600)
try:
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.monotonic() >= deadline:
                print('TIMEOUT', flush=True)
                sys.exit(2)
            time.sleep(0.05)

    print('READY', flush=True)
    sys.stdin.buffer.read()
finally:
    os.close(fd)
