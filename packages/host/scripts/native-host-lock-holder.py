#!/usr/bin/env python3
import argparse
import fcntl
import hashlib
import json
import os
import shutil
import sys
import tempfile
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


def full_digest(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(65536), b''):
            digest.update(chunk)
    return digest.hexdigest()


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


def write_pid_marker(path, pid):
    stage = stage_text(path, str(pid) + '\n')
    os.replace(stage, path)


def write_text_atomic(path, text):
    directory = os.path.dirname(path)
    if directory and not os.path.isdir(directory):
        os.makedirs(directory, exist_ok=True)
    temp = path + '.tmp-' + uuid.uuid4().hex
    try:
        with open(temp, 'w', encoding='utf-8', newline='\n') as handle:
            handle.write(text)
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def stage_text(path, text):
    directory = os.path.dirname(path)
    if directory and not os.path.isdir(directory):
        os.makedirs(directory, exist_ok=True)
    temp = path + '.stage-' + uuid.uuid4().hex
    with open(temp, 'w', encoding='utf-8', newline='\n') as handle:
        handle.write(text)
    return temp


def commit_stage(stage, path):
    if os.path.isdir(path):
        raise ValueError(('WRITE_FAILED', 'manifest path is a directory: ' + path))
    backup = None
    if os.path.exists(path):
        backup = path + '.backup-' + uuid.uuid4().hex
        shutil.copy2(path, backup)
    try:
        os.replace(stage, path)
    except Exception:
        discard(backup)
        raise
    return backup


def discard(path):
    if not path or not os.path.exists(path):
        return
    if os.path.isdir(path):
        shutil.rmtree(path)
    else:
        os.unlink(path)


def trace(event):
    trace_file = os.environ.get('ACB_TEST_TRACE_FILE')
    if trace_file:
        with open(trace_file, 'a', encoding='utf-8') as handle:
            handle.write('%s %d %d\n' % (event, os.getpid(), time.time_ns()))


def write_profile_trace(event, trace_file):
    if trace_file:
        with open(trace_file, 'a', encoding='utf-8') as handle:
            handle.write('%s %d %d\n' % (event, os.getpid(), time.time_ns()))


def write_manifest_pair(paths, text):
    stages = [stage_text(path, text) for path in paths]
    backups = [None] * len(paths)
    committed = []
    try:
        between = int(os.environ.get('ACB_TEST_DELAY_BEFORE_COMMITS_MS', '0') or 0)
        if between > 0:
            pid_file = os.environ.get('ACB_TEST_PID_FILE_BEFORE_COMMITS')
            if pid_file:
                write_pid_marker(pid_file, os.getpid())
            time.sleep(between / 1000.0)

        trace('start')
        for index, path in enumerate(paths):
            backups[index] = commit_stage(stages[index], path)
            committed.append(path)
            if index == 0 and os.environ.get('ACB_TEST_FAIL_PROFILE_COMMIT') == '1':
                raise ValueError(('WRITE_FAILED', 'profile manifest commit failed'))
        delay = int(os.environ.get('ACB_TEST_WRITE_DELAY_MS', '0') or 0)
        if delay > 0:
            time.sleep(delay / 1000.0)
        trace('end')
    except Exception:
        for index in reversed(range(len(committed))):
            path = committed[index]
            discard(path)
            if backups[index]:
                os.replace(backups[index], path)
        if committed:
            write_profile_trace('rollback', os.environ.get('ACB_TEST_PROFILE_TRACE_FILE'))
        raise
    finally:
        for stage in stages:
            discard(stage)
        for backup in backups:
            discard(backup)


def acquire_flock(path, timeout_ms):
    directory = os.path.dirname(path)
    if directory and not os.path.isdir(directory):
        os.makedirs(directory, exist_ok=True)
    deadline = time.monotonic() + timeout_ms / 1000.0
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except BlockingIOError:
            if time.monotonic() >= deadline:
                os.close(fd)
                return None
            time.sleep(0.05)


def profile_lock_path(profile_dir):
    absolute = os.path.realpath(profile_dir)
    identity = str(os.getuid()) + '|' + absolute
    digest = hashlib.sha256(identity.encode('utf-8')).hexdigest()[:16]
    return os.path.join(tempfile.gettempdir(), 'agent-cookie-bridge-profile-' + digest + '.lock')


def prepare_launcher(command):
    host_path = command.get('hostPath', '')
    if not os.path.isabs(host_path):
        raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Launcher path must be absolute: ' + host_path))
    expected = command.get('expectedLauncherDigest', '')
    template = command.get('launcherTemplate', '')
    if template and not os.path.isfile(host_path):
        stage = stage_text(host_path, open(template, encoding='utf-8').read())
        os.chmod(stage, 0o755)
        os.replace(stage, host_path)
    if not os.path.isfile(host_path):
        raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Launcher is not published: ' + host_path))
    if full_digest(host_path) != expected:
        raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Launcher hash mismatch: ' + host_path))
    if not os.access(host_path, os.X_OK):
        os.chmod(host_path, 0o755)
    return host_path


def prepare_sidecar(host_path, command):
    sidecar = os.path.join(os.path.dirname(host_path), 'native-host-launch.cfg')
    node_path = command.get('nodePath', '')
    host_script = command.get('hostScriptPath', '')
    if not os.path.exists(sidecar) and (node_path or host_script):
        if not node_path or not os.path.isfile(node_path):
            raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Node is not an existing file: ' + node_path))
        if not host_script or not os.path.isfile(host_script):
            raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Host script is not an existing file: ' + host_script))
        write_text_atomic(sidecar, 'node=' + node_path + '\nhostScript=' + host_script + '\n')
    if not os.path.isfile(sidecar):
        raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Launcher config is not published: ' + sidecar))
    values = read_sidecar(sidecar)
    for key in ('node', 'hostScript'):
        value = values.get(key, '')
        if not os.path.isabs(value) or not os.path.isfile(value):
            raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Configured ' + key + ' is not an existing absolute file: ' + value))
    return sidecar


def run_command(command):
    profile_fd = None
    profile_trace = os.environ.get('ACB_TEST_PROFILE_TRACE_FILE')
    try:
        host_path = prepare_launcher(command)
        prepare_sidecar(host_path, command)

        delay = int(os.environ.get('ACB_TEST_DELAY_MS', '0') or 0)
        if delay > 0:
            pid_file = os.environ.get('ACB_TEST_PID_FILE')
            if pid_file:
                write_pid_marker(pid_file, os.getpid())
            time.sleep(delay / 1000.0)

        operation = command.get('operation', '')
        if operation not in ('install-manifest', 'register'):
            raise ValueError(('LOCK_HOLDER_FAILED', 'unsupported registration operation: ' + operation))
        browser = command.get('browser')
        install_dir = command.get('installDir', '')
        manifest_name = 'native-host-chrome.json' if browser == 'chrome' else 'native-host-firefox.json'
        install_manifest = os.path.join(install_dir, manifest_name)
        manifest_text = json.dumps(command.get('manifest', {}), indent=2) + '\n'

        browser_dir = str(command.get('browserManifestDir', ''))
        browser_manifest = os.path.join(browser_dir, str(command.get('browserManifestName', 'com.agent_cookie_bridge.json'))) if browser_dir else ''
        manifest_paths = [install_manifest]
        data = {'manifestPath': install_manifest}
        if operation == 'register' and browser == 'firefox':
            profile_dir = str(command.get('profileDir', ''))
            if not profile_dir.strip():
                raise ValueError(('WRITE_FAILED', 'Firefox registration needs a profile directory'))
            if not os.path.isabs(profile_dir):
                raise ValueError(('WRITE_FAILED', 'Firefox profile directory must be absolute: ' + profile_dir))
            profile_dir = os.path.realpath(profile_dir)
            profile_fd = acquire_flock(profile_lock_path(profile_dir), args.timeout_ms)
            if profile_fd is None:
                raise ValueError(('REGISTRATION_LOCKED', 'another Firefox registration is still writing this profile'))
            profile_manifest = os.path.join(profile_dir, 'native-messaging-hosts', 'com.agent_cookie_bridge.json')
            manifest_paths.append(profile_manifest)
            data['installManifestPath'] = install_manifest
            data['manifestPath'] = profile_manifest
        if browser_manifest:
            manifest_paths.append(browser_manifest)
            data['browserManifestPath'] = browser_manifest
        if profile_trace and operation == 'register' and browser == 'firefox':
            write_profile_trace('start', profile_trace)
            profile_delay = int(os.environ.get('ACB_TEST_PROFILE_DELAY_MS', '0') or 0)
            if profile_delay > 0:
                time.sleep(profile_delay / 1000.0)
        try:
            write_manifest_pair(manifest_paths, manifest_text)
        finally:
            if profile_trace and operation == 'register' and browser == 'firefox':
                write_profile_trace('end', profile_trace)
        return {'ok': True, 'data': data}
    except ValueError as error:
        code, message = error.args[0]
        return {'ok': False, 'error': {'code': code, 'message': message}}
    except Exception as error:
        return {'ok': False, 'error': {'code': 'WRITE_FAILED', 'message': str(error)}}
    finally:
        if profile_fd is not None:
            os.close(profile_fd)


os.makedirs(os.path.dirname(args.path), exist_ok=True)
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
