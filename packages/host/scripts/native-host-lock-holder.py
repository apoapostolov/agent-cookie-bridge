#!/usr/bin/env python3
import argparse
import errno
import fcntl
import hashlib
import json
import os
import shutil
import stat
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


def read_text_or_none(path):
    if not os.path.isfile(path):
        return None
    with open(path, 'r', encoding='utf-8', newline='') as handle:
        return handle.read()


def trace(event):
    trace_file = os.environ.get('ACB_TEST_TRACE_FILE')
    if trace_file:
        with open(trace_file, 'a', encoding='utf-8') as handle:
            handle.write('%s %d %d\n' % (event, os.getpid(), time.time_ns()))


def write_profile_trace(event, trace_file):
    if trace_file:
        with open(trace_file, 'a', encoding='utf-8') as handle:
            handle.write('%s %d %d\n' % (event, os.getpid(), time.time_ns()))


def private_state_dir():
    configured = os.environ.get('ACB_TEST_PRIVATE_STATE_DIR')
    if configured:
        directory = configured
    else:
        root = os.environ.get('XDG_STATE_HOME')
        if not root or not os.path.isabs(root):
            root = os.path.join(os.path.expanduser('~'), '.local', 'state')
        directory = os.path.join(root, 'agent-cookie-bridge')
    if os.path.islink(directory):
        raise ValueError(('REGISTRATION_LOCKED', 'private state directory is a symlink: ' + directory))
    os.makedirs(directory, mode=0o700, exist_ok=True)
    info = os.stat(directory)
    if info.st_uid != os.getuid() or not stat.S_ISDIR(info.st_mode):
        raise ValueError(('REGISTRATION_LOCKED', 'private state directory is not owned by the current user: ' + directory))
    return directory


def identity_digest(identity):
    return hashlib.sha256((str(os.getuid()) + '|' + identity).encode('utf-8')).hexdigest()[:16]


def browser_identity(command):
    directory = str(command.get('browserManifestDir', ''))
    name = str(command.get('browserManifestName', 'com.agent_cookie_bridge.json'))
    if directory:
        return 'manifest|' + os.path.abspath(os.path.join(directory, name))
    return 'browser|' + str(command.get('browser', ''))


def transaction_path(command):
    locks = os.path.join(private_state_dir(), 'locks')
    os.makedirs(locks, mode=0o700, exist_ok=True)
    return os.path.join(locks, 'tx-' + identity_digest(browser_identity(command)) + '.json')


def shared_lock_path(command):
    locks = os.path.join(private_state_dir(), 'locks')
    os.makedirs(locks, mode=0o700, exist_ok=True)
    return os.path.join(locks, 'shared-' + identity_digest(browser_identity(command)) + '.lock')


def profile_lock_path(profile_dir):
    locks = os.path.join(private_state_dir(), 'locks')
    os.makedirs(locks, mode=0o700, exist_ok=True)
    identity = 'profile|' + os.path.realpath(profile_dir)
    return os.path.join(locks, 'profile-' + identity_digest(identity) + '.lock')


def recover_transaction(path):
    if not os.path.isfile(path):
        return
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            record = json.load(handle)
    except Exception as error:
        raise ValueError(('WRITE_FAILED', 'unreadable registration transaction: ' + str(error)))
    entries = record.get('entries', [])
    originals = record.get('originals', [])
    if len(entries) != len(originals):
        raise ValueError(('WRITE_FAILED', 'incomplete registration transaction: ' + path))
    if not entries:
        discard(path)
        return
    if all(read_text_or_none(entry['path']) == entry['text'] for entry in entries):
        discard(path)
        return
    for index in reversed(range(len(entries))):
        original = originals[index]
        target = entries[index]['path']
        if original is None:
            discard(target)
        else:
            write_text_atomic(target, original)
    for stage in record.get('stages', []):
        discard(stage)
    for backup in record.get('backups', []):
        discard(backup)
    discard(path)


def sleep_from_env(name, pid_env=''):
    delay = int(os.environ.get(name, '0') or 0)
    if delay > 0:
        pid_file = os.environ.get(pid_env) if pid_env else ''
        if pid_file:
            write_pid_marker(pid_file, os.getpid())
        time.sleep(delay / 1000.0)


def write_manifest_pair(paths, text, sidecar=None, transaction=None, failure_path=''):
    entries = []
    if sidecar:
        entries.append({'path': sidecar['path'], 'text': sidecar['text']})
    entries.extend({'path': path, 'text': text} for path in paths)
    stages = []
    backups = [None] * len(entries)
    originals = []
    committed = []
    failing_stage = os.environ.get('ACB_TEST_FAIL_STAGE_BASENAME', '')
    before = int(os.environ.get('ACB_TEST_DELAY_BEFORE_COMMITS_MS', '0') or 0)
    trace('start')
    try:
        if before > 0:
            pid_file = os.environ.get('ACB_TEST_PID_FILE_BEFORE_COMMITS')
            if pid_file:
                write_pid_marker(pid_file, os.getpid())
            time.sleep(before / 1000.0)
        for entry in entries:
            if failing_stage and os.path.basename(entry['path']) == failing_stage:
                raise ValueError(('WRITE_FAILED', 'staging failed for ' + entry['path']))
            stages.append(stage_text(entry['path'], entry['text']))
            originals.append(read_text_or_none(entry['path']))
        if transaction:
            record = {
                'entries': entries,
                'originals': originals,
                'stages': stages,
                'backups': backups
            }
            write_text_atomic(transaction, json.dumps(record, separators=(',', ':')))
        sleep_from_env('ACB_TEST_PROFILE_DELAY_MS')
        for index, entry in enumerate(entries):
            backups[index] = commit_stage(stages[index], entry['path'])
            committed.append(index)
            first_manifest = 1 if sidecar else 0
            if index == first_manifest and len(entries) > index + 1 and os.environ.get('ACB_TEST_DELAY_BETWEEN_COMMITS_MS', '0') != '0':
                pid_file = os.environ.get('ACB_TEST_PID_FILE_BETWEEN_COMMITS')
                if pid_file:
                    write_pid_marker(pid_file, os.getpid())
                sleep_from_env('ACB_TEST_DELAY_BETWEEN_COMMITS_MS')
            if failure_path and entry['path'] == failure_path and os.environ.get('ACB_TEST_FAIL_PROFILE_COMMIT') == '1':
                raise ValueError(('WRITE_FAILED', 'profile manifest commit failed'))
        sleep_from_env('ACB_TEST_WRITE_DELAY_MS')
        trace('end')
    except Exception:
        for index in reversed(committed):
            entry = entries[index]
            original = originals[index]
            if original is None:
                discard(entry['path'])
            else:
                write_text_atomic(entry['path'], original)
        if committed:
            write_profile_trace('rollback', os.environ.get('ACB_TEST_PROFILE_TRACE_FILE'))
        raise
    finally:
        for stage in stages:
            discard(stage)
        for backup in backups:
            discard(backup)
        if transaction:
            discard(transaction)


def expected_lock_uid():
    override = os.environ.get('ACB_TEST_EXPECTED_LOCK_UID')
    return int(override) if override else os.getuid()


def acquire_flock(path, timeout_ms):
    directory = os.path.dirname(path)
    if directory and not os.path.isdir(directory):
        os.makedirs(directory, mode=0o700, exist_ok=True)
    deadline = time.monotonic() + timeout_ms / 1000.0
    flags = os.O_RDWR | os.O_CREAT
    if hasattr(os, 'O_NOFOLLOW'):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(path, flags, 0o600)
    except OSError as error:
        if error.errno == errno.ELOOP or os.path.islink(path):
            raise ValueError(('REGISTRATION_LOCKED', 'lock path is a symlink: ' + path))
        raise
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != expected_lock_uid():
            raise ValueError(('REGISTRATION_LOCKED', 'lock file is not a private regular file: ' + path))
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return fd
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    os.close(fd)
                    return None
                time.sleep(0.05)
    except Exception:
        os.close(fd)
        raise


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
    desired = None
    if node_path and host_script:
        if not os.path.isabs(node_path) or not os.path.isfile(node_path):
            raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Node is not an existing file: ' + node_path))
        if not os.path.isabs(host_script) or not os.path.isfile(host_script):
            raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Host script is not an existing file: ' + host_script))
        desired = 'node=' + node_path + '\nhostScript=' + host_script + '\n'
    if not os.path.isfile(sidecar):
        if desired is None:
            raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Launcher config is not published: ' + sidecar))
        return {'path': sidecar, 'text': desired}
    if desired is None:
        values = read_sidecar(sidecar)
        for key in ('node', 'hostScript'):
            value = values.get(key, '')
            if not os.path.isabs(value) or not os.path.isfile(value):
                raise ValueError(('LAUNCHER_NOT_INSTALLED', 'Configured ' + key + ' is not an existing absolute file: ' + value))
        return None
    return {'path': sidecar, 'text': desired}


def run_command(command):
    shared_fd = None
    profile_fd = None
    profile_trace = os.environ.get('ACB_TEST_PROFILE_TRACE_FILE')
    try:
        operation = command.get('operation', '')
        if operation not in ('install-manifest', 'register'):
            raise ValueError(('LOCK_HOLDER_FAILED', 'unsupported registration operation: ' + operation))
        browser = command.get('browser')
        install_dir = command.get('installDir', '')
        manifest_name = 'native-host-chrome.json' if browser == 'chrome' else 'native-host-firefox.json'
        install_manifest = os.path.join(install_dir, manifest_name)
        manifest_text = json.dumps(command.get('manifest', {}), indent=2) + '\n'
        manifest_paths = [install_manifest]
        data = {'manifestPath': install_manifest}
        profile_manifest = ''
        profile_dir = ''
        browser_dir = str(command.get('browserManifestDir', ''))
        browser_manifest = ''
        if browser_dir:
            browser_manifest = os.path.abspath(os.path.join(browser_dir, str(command.get('browserManifestName', 'com.agent_cookie_bridge.json'))))

        shared_fd = acquire_flock(shared_lock_path(command), args.timeout_ms)
        if shared_fd is None:
            raise ValueError(('REGISTRATION_LOCKED', 'another registration is still writing this browser'))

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
        if operation == 'register' and browser_manifest:
            manifest_paths.append(browser_manifest)
            data['browserManifestPath'] = browser_manifest

        transaction = transaction_path(command)
        recover_transaction(transaction)
        host_path = prepare_launcher(command)
        sidecar = prepare_sidecar(host_path, command)

        sleep_from_env('ACB_TEST_DELAY_MS', 'ACB_TEST_PID_FILE')
        try:
            if profile_trace and profile_manifest:
                write_profile_trace('start', profile_trace)
            write_manifest_pair(manifest_paths, manifest_text, sidecar=sidecar, transaction=transaction, failure_path=profile_manifest)
        finally:
            if profile_trace and profile_manifest:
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
        if shared_fd is not None:
            os.close(shared_fd)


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
