#!/usr/bin/env python3
import argparse
import fcntl
import hashlib
import json
import os
import sys
import time
import uuid

parser = argparse.ArgumentParser()
parser.add_argument('--path', required=True)
parser.add_argument('--timeout-ms', type=int, default=10000)
parser.add_argument('--command', action='store_true')
args = parser.parse_args()


def emit(payload):
    print('RESULT ' + json.dumps(payload, separators=(',', ':')), flush=True)


def emit_failure(code, message):
    emit({'ok': False, 'error': {'code': code, 'message': message}})


def launcher_digest(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(65536), b''):
            digest.update(chunk)
    return digest.hexdigest()[:12]


def read_sidecar(path):
    values = {}
    with open(path, 'r', encoding='utf-8') as handle:
        for line in handle:
            line = line.rstrip('\r\n')
            if line.startswith('node='):
                values['node'] = line[len('node='):]
            elif line.startswith('hostScript='):
                values['hostScript'] = line[len('hostScript='):]
    return values


def write_json(path, value):
    directory = os.path.dirname(path)
    if directory and not os.path.isdir(directory):
        os.makedirs(directory, exist_ok=True)
    temp = path + '.tmp-' + uuid.uuid4().hex
    try:
        with open(temp, 'w', encoding='utf-8', newline='\n') as handle:
            json.dump(value, handle, indent=2)
            handle.write('\n')
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def run_command(command):
    try:
        host_path = command.get('hostPath', '')
        if not os.path.isabs(host_path):
            raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Launcher path must be absolute: ' + host_path))
        if not os.path.isfile(host_path):
            raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Launcher is not published: ' + host_path))
        if launcher_digest(host_path) != command.get('expectedLauncherDigest', ''):
            raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Launcher hash mismatch: ' + host_path))

        sidecar = os.path.join(os.path.dirname(host_path), 'native-host-launch.cfg')
        if not os.path.isfile(sidecar):
            raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Launcher config is not published: ' + sidecar))
        values = read_sidecar(sidecar)
        for key in ('node', 'hostScript'):
            value = values.get(key, '')
            if not os.path.isabs(value) or not os.path.isfile(value):
                raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Configured ' + key + ' is not an existing absolute file: ' + value))

        delay = int(os.environ.get('ACB_TEST_DELAY_MS', '0') or 0)
        if delay > 0:
            pid_file = os.environ.get('ACB_TEST_PID_FILE')
            if pid_file:
                with open(pid_file, 'w', encoding='utf-8') as handle:
                    handle.write(str(os.getpid()))
            time.sleep(delay / 1000.0)

        browser = command.get('browser')
        install_dir = command.get('installDir', '')
        manifest_name = 'native-host-chrome.json' if browser == 'chrome' else 'native-host-firefox.json'
        install_manifest = os.path.join(install_dir, manifest_name)
        write_json(install_manifest, command.get('manifest', {}))

        between_delay = int(os.environ.get('ACB_TEST_DELAY_BETWEEN_WRITES_MS', '0') or 0)
        if between_delay > 0:
            between_pid_file = os.environ.get('ACB_TEST_PID_FILE_BETWEEN_WRITES')
            if between_pid_file:
                with open(between_pid_file, 'w', encoding='utf-8') as handle:
                    handle.write(str(os.getpid()))
            time.sleep(between_delay / 1000.0)

        data = {'manifestPath': install_manifest}
        if browser == 'firefox':
            profile_dir = command.get('profileDir', '')
            if not profile_dir:
                raise ValueError(('WRITE_FAILED', 'Firefox registration needs a profile directory'))
            profile_manifest = os.path.join(profile_dir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json')
            write_json(profile_manifest, command.get('manifest', {}))
            data['installManifestPath'] = install_manifest
            data['manifestPath'] = profile_manifest
        return {'ok': True, 'data': data}
    except ValueError as error:
        code, message = error.args[0]
        return {'ok': False, 'error': {'code': code, 'message': message}}
    except Exception as error:
        return {'ok': False, 'error': {'code': 'WRITE_FAILED', 'message': str(error)}}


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
    if not args.command:
        sys.stdin.buffer.read()
        sys.exit(0)

    line = sys.stdin.readline()
    if not line:
        emit_failure('LOCK_HOLDER_FAILED', 'no registration command was received')
        sys.exit(1)
    try:
        command = json.loads(line)
    except Exception as error:
        emit_failure('LOCK_HOLDER_FAILED', 'invalid registration command: ' + str(error))
        sys.exit(1)

    result = run_command(command)
    emit(result)
    sys.exit(0)
finally:
    os.close(fd)
