#!/usr/bin/env python3
"""macOS full-stack acceptance probe; needs bun, real dsh, zstd and workspace dependencies.

From the repository root: python3 -B cli/src/dsh/__fixtures__/probe-hapi-dsh-fork.py
Use --source-only to check the real Web/Runner/DSH projection before fork RPC wiring lands.
Use --extras for repeated previews/confirmation and a mismatched epoch. --archive-reopen
also tests lifecycle recovery; some macOS sandbox-exec environments block setuid /bin/ps,
which the Runner needs to verify that a session's process tree stopped.
No production config is inherited, no credentials are printed, and no tool calls are mocked
into the agent. The fake HTTP provider emits fixed answers independent of history.
"""

import argparse
from contextlib import ExitStack
import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid


REPO = Path(__file__).resolve().parents[4]
PREFIX, SUFFIX, CHILD, PARENT, REOPEN = [f'HAPI_FORK_{part}_O9Q7' for part in ('FIRST', 'SECOND', 'CHILD', 'PARENT', 'REOPEN')]
ANSWERS = {prompt: f'HAPI_FAKE_REPLY_{i}_VC2K' for i, prompt in enumerate((PREFIX, SUFFIX, CHILD, PARENT, REOPEN), 1)}
SANDBOX = '/usr/bin/sandbox-exec'
LOCAL_NET = ('(version 1)(allow default)(deny network*)'
             '(allow network-bind network-inbound (local ip "localhost:*"))'
             '(allow network-outbound (remote ip "localhost:*"))')


def need(condition, label):
    if not condition:
        raise RuntimeError(label)


def eventually(label, read, until=bool, timeout=25):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = read()
        if until(result):
            return result
        time.sleep(0.1)
    raise RuntimeError(f'timed out: {label}')


def say(**result):
    print(json.dumps(result), flush=True)


def start_model(stack):
    requests = []

    class Model(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            messages = payload.get('messages', [])
            # Select by the last marked user prompt, never by its conversation prefix.
            prompt = next((mark for row in reversed(messages) if row.get('role') == 'user'
                           for mark in ANSWERS if mark in json.dumps(row.get('content'))), None)
            if prompt is None or not self.path.split('?')[0].endswith('/messages'):
                self.send_error(400, 'Unexpected synthetic model request')
                return
            requests.append((prompt, messages))
            frames = [
                ('message_start', {'message': {'id': f'fixture-{uuid.uuid4()}', 'type': 'message', 'role': 'assistant',
                    'model': 'deepseek-flash', 'content': [], 'stop_reason': None, 'stop_sequence': None,
                    'usage': {'input_tokens': 200, 'output_tokens': 0}}}),
                ('content_block_start', {'index': 0, 'content_block': {'type': 'text', 'text': ''}}),
                ('content_block_delta', {'index': 0, 'delta': {'type': 'text_delta', 'text': ANSWERS[prompt]}}),
                ('content_block_stop', {'index': 0}),
                ('message_delta', {'delta': {'stop_reason': 'end_turn', 'stop_sequence': None}, 'usage': {'output_tokens': 4}}),
                ('message_stop', {}),
            ]
            content = ''.join(f'event: {kind}\ndata: {json.dumps(dict(type=kind, **row))}\n\n' for kind, row in frames).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Content-Length', str(len(content)))
            self.end_headers()
            self.wfile.write(content)

    model = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Model)
    thread = threading.Thread(target=model.serve_forever, daemon=True)
    thread.start()
    stack.callback(model.server_close)
    stack.callback(model.shutdown)
    return model.server_port, requests


def model_conversation(requests, prompt, turns):
    matching = [messages for trigger, messages in requests if trigger == prompt]
    need(len(matching) == 1, f'expected exactly one model request for {prompt}, got {len(matching)}')
    markers = {**{key: 'user' for key in ANSWERS}, **{value: 'assistant' for value in ANSWERS.values()}}
    actual = [(row.get('role'), marker) for row in matching[0]
              for marker in markers if marker in json.dumps(row.get('content'))]
    expected = [(markers[marker], marker) for marker in turns]
    need(actual == expected, f'wrong ordered model context for {prompt}: {actual}')


def kill_group(leader):
    try:
        os.killpg(leader, signal.SIGTERM)
    except ProcessLookupError:
        return
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        try:
            os.killpg(leader, 0)
        except ProcessLookupError:
            return
        time.sleep(0.05)
    try:
        os.killpg(leader, signal.SIGKILL)
    except ProcessLookupError:
        pass


class Probe:
    def __init__(self, stack, home, bun, dsh, fork_cli=None):
        self.stack, self.home, self.bun = stack, home, bun
        self.sandbox = [SANDBOX, '-p', LOCAL_NET +
                        f'(deny file-read* (subpath {json.dumps(str(Path.home().resolve()))}))' +
                        f'(allow file-read* (subpath {json.dumps(str(REPO))}) (subpath {json.dumps(str(home))}))' +
                        '(deny file-write*)' +
                        f'(allow file-write* (subpath {json.dumps(str(home))}) (literal "/dev/null"))']
        self.token = secrets.token_urlsafe(24)
        self.model_key = secrets.token_urlsafe(24)
        self.jwt = None
        self.processes = {}
        self.sessions = set()
        for name in ('hapi', 'dsh', 'os', 'agents', 'work', 'tmp', 'cache', 'config'):
            (home / name).mkdir()
        self.work = home / 'work'
        model_port, self.requests = start_model(stack)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            hub_port = sock.getsockname()[1]
        self.base = f'http://127.0.0.1:{hub_port}'
        self.http = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self.env = dict(PATH=os.pathsep.join(dict.fromkeys([str(Path(bun).parent), str(Path(dsh).parent),
            '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'])), HOME=str(home / 'os'),
            TMPDIR=str(home / 'tmp'), XDG_CONFIG_HOME=str(home / 'config'), XDG_CACHE_HOME=str(home / 'cache'),
            HAPI_HOME=str(home / 'hapi'), DB_PATH=str(home / 'hapi' / 'hapi.db'),
            HAPI_API_URL=self.base, HAPI_PUBLIC_URL=self.base, HAPI_LISTEN_HOST='127.0.0.1', HAPI_LISTEN_PORT=str(hub_port),
            HAPI_TELEMETRY_LEVEL='0', TELEGRAM_NOTIFICATION='false', SERVERCHAN_NOTIFICATION='false',
            HAPI_INVOKED_CWD=str(self.work), HAPI_BUN_EXEC=bun, CLI_API_TOKEN=self.token,
            DSH_HOME=str(home / 'dsh'), DSH_AGENTS_HOME=str(home / 'agents'), DSH_TELEMETRY_DISABLED='1',
            DSH_PERMISSION_MODE='read-only', HAPI_DSH_ACP_COMMAND=dsh,
            HAPI_DSH_ACP_ARGS_JSON='["--profile","acp"]',
            DEEPSEEK_BASE_URL=f'http://127.0.0.1:{model_port}', DEEPSEEK_API_KEY=self.model_key)
        if fork_cli is not None:
            self.env['HAPI_DSH_FORK_CLI'] = fork_cli
        (home / 'dsh' / 'cordis.patch.yml').write_text('''- id: acp
  config:
    provider: deepseek-official
    model: deepseek-flash
''', encoding='utf-8')
        self.stack.callback(self.cleanup)

    def run(self, label, entry, *args):
        with (self.home / f'{label}.log').open('wb') as output:
            proc = subprocess.Popen([*self.sandbox, self.bun, '--no-env-file',
                str(REPO / entry), *args], cwd=self.work, env=self.env, stdin=subprocess.DEVNULL,
                stdout=output, stderr=output, start_new_session=True)
        self.processes[label] = proc
        return proc

    def diagnostics(self):
        # Deliberately do not dump process logs, HTTP bodies or environment.
        for label, proc in self.processes.items():
            data = (self.home / f'{label}.log').read_text(errors='replace')
            tags = [tag for tag in ('EADDRINUSE', 'EPERM', 'ENOENT', 'Cannot find module', 'ValidationError',
                'ready', 'Listening', 'Failed', 'failed', 'Error', '[runner]') if tag in data]
            say(process=label, exitCode=proc.poll(), logTags=tags)

    def cleanup(self):
        # Runner-spawned wrappers start a separate process group. Snapshot only
        # direct children of our Runner (never read other process environments).
        runner = self.processes.get('runner')
        groups = set()
        if runner and runner.poll() is None:
            ps = subprocess.run(['/bin/ps', '-axo', 'pid=,ppid=,pgid='], text=True, capture_output=True, check=True)
            for line in ps.stdout.splitlines():
                pid, ppid, pgid = map(int, line.split())
                if ppid == runner.pid and pid == pgid:
                    groups.add(pid)
        for sid in self.sessions:
            try:
                self.api(f'/sessions/{sid}/archive', {}, timeout=5)
            except (RuntimeError, OSError):
                pass
        for group in groups:
            kill_group(group)
        for proc in reversed(self.processes.values()):
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                    proc.wait(timeout=2)
                except (ProcessLookupError, subprocess.TimeoutExpired):
                    kill_group(proc.pid)
                    proc.wait(timeout=5)

    def http_json(self, path, body=None, *, timeout=60):
        request = urllib.request.Request(self.base + path,
            data=None if body is None else json.dumps(body).encode(), headers={'Content-Type': 'application/json',
                **({'Authorization': f'Bearer {self.jwt}'} if self.jwt else {})})
        try:
            with self.http.open(request, timeout=timeout) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            with error:
                try:
                    return error.code, json.load(error)
                except ValueError:
                    return error.code, {}

    def api(self, path, body=None, *, timeout=60):
        status, result = self.http_json('/api' + path, body, timeout=timeout)
        need(status == 200, f'{path}: HTTP {status} (expected 200); '
             f'{str(result.get("code", ""))[:80]} {self.public_error(result.get("error"))}')
        return result

    def public_error(self, detail):
        if not isinstance(detail, str):
            return ''
        for value in (self.token, self.jwt, self.model_key):
            if value:
                detail = detail.replace(value, '[redacted]')
        return detail.splitlines()[0][:190] if detail else ''

    def start(self):
        hub = self.run('hub', 'hub/src/index.ts')

        def healthy():
            need(hub.poll() is None, 'hub exited before health check')
            try:
                with self.http.open(self.base + '/health', timeout=1) as response:
                    return response.status == 200
            except (OSError, urllib.error.URLError):
                return False

        eventually('isolated Hub health', healthy)
        self.jwt = self.api('/auth', {'accessToken': self.token})['token']
        self.run('runner', 'cli/src/index.ts', 'runner', 'start-sync')
        machine = eventually('isolated Runner registered', lambda: self.api('/machines')['machines'])[0]
        # Presence can arrive just before machine RPC registration. Retry only the
        # explicit handler-not-registered response, which never dispatched spawn.
        def spawn():
            result = self.api(f'/machines/{machine["id"]}/spawn', {'directory': str(self.work), 'agent': 'dsh'})
            if result.get('type') != 'success' and 'RPC handler not registered' in str(result.get('message')):
                return None
            return result

        result = eventually('isolated Runner spawn RPC registered', spawn)
        need(result.get('type') == 'success', f'DSH spawn denied: {self.public_error(result.get("message"))}')
        source = result['sessionId']
        self.sessions.add(source)
        self.idle(source)
        return source

    def session(self, sid):
        return self.api(f'/sessions/{sid}')['session']

    def idle(self, sid):
        return eventually('live, idle session', lambda: self.session(sid),
                          lambda row: row.get('active') is True and row.get('thinking') is False)

    def history(self, sid):
        page = self.api(f'/sessions/{sid}/messages?limit=100')
        need(not page.get('hasMore'), 'expected complete, single-page synthetic history')
        return sorted(page['messages'], key=lambda row: row['seq'])

    def turn(self, sid, prompt):
        local_id = str(uuid.uuid4())
        self.api(f'/sessions/{sid}/messages', {'text': prompt, 'localId': local_id})
        eventually(f'reply in Hub and Web row invoked for {prompt}', lambda: self.history(sid),
            lambda rows: any(row.get('localId') == local_id and isinstance(row.get('invokedAt'), int) for row in rows)
            and any(ANSWERS[prompt] in json.dumps(row['content']) for row in rows))
        self.idle(sid)
        return local_id

    def log(self, native):
        need(re.fullmatch(r'[\w-]+', native), 'unexpected native session ID')
        candidates = list((self.home / 'dsh' / 'sessions').glob(f'**/{native}/session.v4.jsonl*'))
        logs = [p for p in candidates if p.name in {'session.v4.jsonl', 'session.v4.jsonl.zst', 'session.v4.jsonl.zstd'}]
        need(len(logs) == 1, f'expected one v4 log in isolated DSH home, got {[p.name for p in candidates]}')
        return logs[0]

    def read_log(self, native):
        path = self.log(native)
        if path.suffix == '.jsonl':
            return path.read_text(encoding='utf-8')
        result = subprocess.run([*self.sandbox, 'zstd', '--quiet', '--decompress', '--stdout', str(path)], env=self.env,
                                capture_output=True, text=True, timeout=10)
        need(result.returncode != 127, 'zstd is required to inspect the installed DSH compressed log')
        return result.stdout if result.returncode == 0 else ''

    def native_snapshot(self, native):
        path = self.log(native).parent
        return {str(file.relative_to(path)): hashlib.sha256(file.read_bytes()).hexdigest()
                for file in path.rglob('*') if file.is_file() and file.suffix in {'.json', '.jsonl', '.zst', '.zstd'}}

    def projection(self, source, native, anchor):
        # Use production projectors against the actual Web history and native log,
        # not a fixture that duplicates their assumptions. Only print shape metadata.
        path = self.home / 'projection.mjs'
        rows = self.history(source)
        say(stage='actual_web_projection', rows=[{
            'seq': r['seq'], 'role': r['content'].get('role'), 'type': r['content'].get('content', {}).get('type'),
            'dataType': r['content'].get('content', {}).get('data', {}).get('type'),
            'invoked': r.get('invokedAt') is not None, 'hasLocalId': bool(r.get('localId')),
            'sessionIdPresent': r.get('sessionId') is not None,
            'metaKeys': sorted(r['content'].get('meta') or {}),
            'dataKeys': sorted(r['content'].get('content', {}).get('data') or {}),
            'deliveryState': r.get('deliveryState'),
        } for r in rows])
        hub = json.dumps((REPO / 'hub/src/sync/dshForkProof.ts').as_uri())
        cli = json.dumps((REPO / 'cli/src/dsh/utils/dshForkTurnProof.ts').as_uri())
        store = json.dumps((REPO / 'hub/src/store/messages.ts').as_uri())
        path.write_text(f'''import {{ projectDshForkProof }} from {hub};
import {{ projectDshNativeForkTurns, proveDshCompletedTurn }} from {cli};
import {{ getAllMessages }} from {store};
import {{ Database }} from 'bun:sqlite';
const {{rows, events, anchor, source}} = JSON.parse(await Bun.stdin.text());
const evaluate = fn => {{ try {{ return {{ value: fn() }}; }} catch (e) {{ return {{ error: e.message }}; }} }};
const db = new Database(process.env.DB_PATH, {{ readonly: true }});
const hub = evaluate(() => projectDshForkProof(getAllMessages(db, source), anchor));
const web = evaluate(() => projectDshForkProof(rows.map(row => ({{ ...row, sessionId: source }})), anchor));
const native = evaluate(() => projectDshNativeForkTurns(events));
const result = hub.value && native.value ? evaluate(() => proveDshCompletedTurn(hub.value.turns, native.value, hub.value.keptTurnCount)) : {{}};
const webMatchesStoredProof = Boolean(hub.value && web.value && hub.value.keptTurnCount === web.value.keptTurnCount &&
    JSON.stringify(hub.value.turns) === JSON.stringify(web.value.turns));
console.log(JSON.stringify({{ hubError: hub.error, webError: web.error, nativeError: native.error, mismatch: result.error,
    hubTurns: hub.value?.turns.length, nativeTurns: native.value?.length, webMatchesStoredProof,
    kept: hub.value?.keptTurnCount, cutEndSeq: result.value }}));
db.close();
''', encoding='utf-8')
        records = [json.loads(line) for line in self.read_log(native).splitlines()]
        projection = subprocess.run([*self.sandbox, self.bun, '--no-env-file', str(path)], cwd=self.work,
            env=self.env, input=json.dumps({'rows': rows, 'events': records[1:], 'anchor': anchor, 'source': source}),
            text=True, capture_output=True, timeout=10)
        need(projection.returncode == 0, f'projection helper exited {projection.returncode}')
        result = json.loads(projection.stdout)
        say(stage='anchor_proof', nativeEventTypes=[r['type'] for r in records[1:]], **result)
        return result

    def execute(self, source_only, extras, archive_reopen):
        source = self.start()
        self.turn(source, PREFIX)
        anchor = self.turn(source, SUFFIX)
        model_conversation(self.requests, PREFIX, [PREFIX])
        model_conversation(self.requests, SUFFIX, [PREFIX, ANSWERS[PREFIX], SUFFIX])
        state = self.session(source)['metadata']
        native, host = state['dshSessionId'], state['hostPid']
        snapshot = eventually('two durable native turn/end events', lambda: self.read_log(native),
                              lambda text: text.count('"type":"turn/end"') == 2)
        need(ANSWERS[PREFIX] in snapshot and ANSWERS[SUFFIX] in snapshot, 'native disk missing completed replies')
        say(stage='source', active=True, completedTurns=2, outboundVerified=2)
        proof = self.projection(source, native, anchor)
        need(proof.get('kept') == 1 and proof.get('hubTurns') == proof.get('nativeTurns') == 2
             and proof.get('webMatchesStoredProof') is True and isinstance(proof.get('cutEndSeq'), int),
             'the real HAPI projection does not prove a native cut')
        if source_only:
            return
        source_rows, source_disk = self.history(source), self.native_snapshot(native)
        req = {'intent': 'message', 'messageLocalId': anchor}
        preview = self.api(f'/sessions/{source}/fork-preview', req)
        confirm = {'messageLocalId': anchor, 'boundary': preview['boundary']}
        boundary = preview['boundary']
        need(boundary['mode'] == 'message' and boundary['messageLocalId'] == anchor
             and boundary['nativeTurnId'].split(':')[0] == str(proof['cutEndSeq'])
             and preview['excluded'][0]['localId'] == anchor,
             'preview does not match the independently verified source boundary')
        if extras:
            repeated = self.api(f'/sessions/{source}/fork-preview', req)
            # A new preview owns a fresh operation ID; it must resolve the same cut.
            first_cut, _, first_digest = boundary['nativeTurnId'].split(':')
            next_cut, _, next_digest = repeated['boundary']['nativeTurnId'].split(':')
            need((first_cut, first_digest) == (next_cut, next_digest)
                 and all(repeated[key] == preview[key] for key in ('keptTail', 'excluded', 'counts')),
                 'unchanged source produced a different preview cut')
        say(stage='fork_preview', keptRows=preview['counts']['kept'], excludedRows=preview['counts']['excluded'],
            nativeCut=proof['cutEndSeq'], verifiedAgainstSource=True)
        result = self.api(f'/sessions/{source}/fork', confirm)
        child = result['sessionId']
        self.sessions.add(child)
        need(child != source, 'fork must create an independent HAPI session')
        child_state = self.idle(child)['metadata']
        child_native = child_state['dshSessionId']
        need(child_native != native and child_state['forkedFrom'] == source, 'fork must bind a distinct native child')
        child_rows = self.history(child)
        user_rows = [row for row in child_rows if row['content']['role'] == 'user']
        agent_text = [row['content']['content']['data']['message'] for row in child_rows
                      if row['content']['role'] == 'agent' and
                      row['content']['content'].get('data', {}).get('type') == 'message']
        need(len(user_rows) == 1 and user_rows[0]['content']['content']['text'] == PREFIX
             and ''.join(agent_text) == ANSWERS[PREFIX], 'fork’s initial Web history differs from the prefix')
        self.turn(child, CHILD)
        model_conversation(self.requests, CHILD, [PREFIX, ANSWERS[PREFIX], CHILD])
        if extras:
            same_child = self.api(f'/sessions/{source}/fork', confirm)['sessionId']
            self.sessions.add(same_child)
            need(same_child == child, 'retry of the same confirm produced a second child')
        parent_status = self.idle(source)['metadata']
        need(parent_status['dshSessionId'] == native and parent_status['hostPid'] == host
             and source_rows == self.history(source) and source_disk == self.native_snapshot(native),
             'fork or child prompt mutated the original Web/native record or changed parent host')
        self.turn(source, PARENT)
        model_conversation(self.requests, PARENT, [PREFIX, ANSWERS[PREFIX], SUFFIX, ANSWERS[SUFFIX], PARENT])
        say(stage='live_fork', distinctWebAndNativeIds=True, childInitialWebPrefixOnly=True,
            childOutboundPrefixOnly=True, sourceFilesAndWebUnchanged=True, sourceContinuesIndependently=True)
        if extras:
            status, retry = self.http_json(f'/api/sessions/{source}/fork', confirm)
            if status == 200 and retry.get('sessionId'):
                self.sessions.add(retry['sessionId'])
            need((status == 200 and retry.get('sessionId') == child) or
                 (status == 409 and retry.get('code') == 'boundary_moved'),
                 'previous confirm after parent progress created a duplicate or failed unexpectedly')
            stale_confirm = dict(confirm, boundary=dict(boundary, epoch=boundary['epoch'] + 1))
            status, stale = self.http_json(f'/api/sessions/{source}/fork', stale_confirm)
            if status == 200 and stale.get('sessionId'):
                self.sessions.add(stale['sessionId'])
            need(status == 409 and stale.get('code') == 'boundary_moved', 'mismatched epoch was not rejected')
            say(stage='extras', repeatedPreviewCutStable=True, repeatedConfirmSameChild=True,
                retryAfterSourceProgressDidNotDuplicate=True, mismatchedEpochRejected=True)
        if archive_reopen:
            def archive_child():
                status, response = self.http_json(f'/api/sessions/{child}/archive', {}, timeout=45)
                if status == 409 and response.get('code') == 'archive-cleanup-unconfirmed':
                    return False  # Hub explicitly reports retry is appropriate.
                need(status == 200, f'archive child: HTTP {status} {self.public_error(response.get("error"))}')
                return True

            eventually('fork child archive cleanup confirmed', archive_child, timeout=35)
            eventually('fork child archived', lambda: self.session(child),
                       lambda row: not row['active'] and row['metadata'].get('lifecycleState') == 'archived')
            reopened = self.api(f'/sessions/{child}/reopen', {})
            need(reopened['sessionId'] == child and self.idle(child)['metadata']['dshSessionId'] == child_native,
                 'reopen changed HAPI or native identity')
            self.turn(child, REOPEN)
            model_conversation(self.requests, REOPEN, [PREFIX, ANSWERS[PREFIX], CHILD, ANSWERS[CHILD], REOPEN])
            say(stage='archive_reopen', keptWebAndNativeIdentity=True, reopenedOutboundVerified=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source-only', action='store_true')
    parser.add_argument('--extras', action='store_true', help='exercise repeated preview/confirm and mismatched epoch')
    parser.add_argument('--archive-reopen', action='store_true', help='also archive and reopen the child')
    parser.add_argument('--bun', default=shutil.which('bun'))
    parser.add_argument('--dsh', default=shutil.which('dsh'))
    parser.add_argument('--fork-cli', help='absolute official DSH Node CLI for the fork sidecar')
    options = parser.parse_args()
    if options.fork_cli and not Path(options.fork_cli).is_absolute():
        parser.error('--fork-cli must be an absolute path')
    if not options.bun or not options.dsh or not Path(SANDBOX).is_file():
        parser.error('requires bun, real dsh and macOS sandbox-exec')
    bun, dsh = (os.path.abspath(path) for path in (options.bun, options.dsh))
    # Run outside the checkout so dotenv discovery and provider workspace context
    # start at an empty synthetic workspace, never at the real user repository.
    with tempfile.TemporaryDirectory(prefix='hapi-dsh-fork-', dir='/tmp') as home, ExitStack() as stack:
        probe = Probe(stack, Path(home).resolve(), bun, dsh, options.fork_cli)
        try:
            probe.execute(options.source_only, options.extras, options.archive_reopen)
        except Exception:
            probe.diagnostics()
            raise
    say(result='PASS', mode='source-only' if options.source_only else 'full-stack')


if __name__ == '__main__':
    main()
