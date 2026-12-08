#!/usr/bin/env python3
"""Infino adapter: one long-lived worker holds the Infino connection; ./query talks to it over
a Unix socket, so hot tries reuse the connection's in-memory metadata and a restart (./stop,
./start) makes the next try cold.

Infino is an embedded engine (the `infino` Python package). The table lives at INFINO_URI: a
local directory, or an object-store URI (s3://bucket/prefix). Object-store runs are cacheless
by default (no INFINO_CACHE_DIR): every try reads the store, like the other S3 columns."""
import fcntl
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import signal
import socket
import socketserver
import subprocess
import sys
import threading
import time

HERE = Path(__file__).resolve().parent
TABLE = 'otel_logs'
# The queried columns, as the corpus spells them. The table stores them lowercased: DataFusion
# folds unquoted identifiers to lowercase, so queries keep the corpus spelling (Body, ServiceName).
COLUMNS = ['Timestamp', 'TraceId', 'SeverityText', 'SeverityNumber', 'ServiceName', 'Body', 'ScopeName']


def configuration():
    uri = os.environ.get('INFINO_URI') or str(HERE / '.data' / 'db')
    if '://' not in uri:
        uri = str(Path(uri).resolve())
    cache_dir = os.environ.get('INFINO_CACHE_DIR') or None
    return {
        'uri': uri,
        'cache_dir': str(Path(cache_dir).resolve()) if cache_dir else None,
        'cache_budget_bytes': int(os.environ['INFINO_CACHE_BUDGET_BYTES']) if os.environ.get('INFINO_CACHE_BUDGET_BYTES') else None,
        'analyzer': os.environ.get('INFINO_ANALYZER', 'pattern'),
        'append_rows': int(os.environ.get('INFINO_APPEND_ROWS', '4000000')),
        'target_superfile_mb': int(os.environ['INFINO_TARGET_SUPERFILE_MB']) if os.environ.get('INFINO_TARGET_SUPERFILE_MB') else None,
    }


def connect(config):
    import infino
    kwargs = {}
    if config['cache_dir']:
        kwargs['cache_dir'] = config['cache_dir']
        if config['cache_budget_bytes']:
            kwargs['cache_budget_bytes'] = config['cache_budget_bytes']
    return infino.connect(config['uri'], **kwargs)


def state_dir():
    # Short path: AF_UNIX has a 104-byte limit on macOS. One state dir per checkout.
    key = hashlib.sha256(str(HERE).encode()).hexdigest()[:12]
    path = Path(os.environ.get('INFINO_STATE_DIR', f'/tmp/searchbench-infino-{os.getuid()}-{key}'))
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.is_symlink() or path.stat().st_uid != os.getuid():
        raise ValueError(f'unsafe worker state directory: {path}')
    path.chmod(0o700)
    return path.resolve()


# --- query macros -------------------------------------------------------------------------
# Token semantics follow the bench: tokens are the maximal ASCII alphanumeric runs of
# lower(Body). Fuzzy terms have no index form, so sb_fuzzy(Body, 'term', d) expands to an
# indexed ILIKE prefilter plus one regex over the tokens within Damerau-Levenshtein distance d.

SEP = '[^a-zA-Z0-9]'
ALNUM = '[a-zA-Z0-9]'


def _ci(ch):
    if ch == '.':
        return ALNUM
    if ch.isalpha():
        return f'[{ch.lower()}{ch.upper()}]'
    return re.escape(ch)


def _ball1(atoms):
    """Every atom list one edit from `atoms` ('.' = any token character): the atoms themselves,
    a deletion, a substitution, an insertion, or an adjacent transposition."""
    n = len(atoms)
    out = {atoms}
    for i in range(n):
        out.add(atoms[:i] + atoms[i + 1:])
        out.add(atoms[:i] + ('.',) + atoms[i + 1:])
    for i in range(n + 1):
        out.add(atoms[:i] + ('.',) + atoms[i:])
    for i in range(n - 1):
        out.add(atoms[:i] + (atoms[i + 1], atoms[i]) + atoms[i + 2:])
    return out


def fuzzy_predicate(column, term, distance):
    if distance not in (1, 2) or not re.fullmatch(r'[a-z0-9]+', term):
        raise ValueError('sb_fuzzy takes a lowercase alphanumeric term and distance 1 or 2')
    ball = _ball1(tuple(term))
    if distance == 2:
        ball = set().union(*(_ball1(b) for b in ball))
    ball.discard(())
    alternatives = sorted(''.join(_ci(a) for a in b) for b in ball)
    regex = f"(^|{SEP})({'|'.join(alternatives)})($|{SEP})"
    # Prefilter: d edits (a transposition across a cut counts twice) leave at least one of
    # 2d+1 consecutive pieces of the term intact, so a matching row contains one of them.
    pieces, parts = 2 * distance + 1, []
    size, extra = divmod(len(term), pieces)
    at = 0
    for i in range(pieces):
        width = size + (1 if i < extra else 0)
        parts.append(term[at:at + width])
        at += width
    prefilter = ' OR '.join(f"{column} ILIKE '%{p}%'" for p in parts if p)
    return f"(({prefilter}) AND regexp_like({column}, '{regex}'))"


FUZZY = re.compile(r"sb_fuzzy\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*,\s*'([a-z0-9]+)'\s*,\s*([12])\s*\)")


def expand(sql):
    return FUZZY.sub(lambda m: fuzzy_predicate(m.group(1), m.group(2), int(m.group(3))), sql)


# --- load ---------------------------------------------------------------------------------

def source_files():
    root = os.environ.get('SEARCHBENCH_DATA_DIR')
    if not root:
        raise ValueError('set SEARCHBENCH_DATA_DIR')
    files = sorted(Path(root).resolve().glob('part_*.parquet'))
    if not files:
        raise ValueError(f'no part_*.parquet under {root}')
    return files


def table_schema(source_schema):
    import pyarrow as pa
    fields = []
    for name in COLUMNS:
        field = source_schema.field(name)
        # FTS columns are LargeUtf8.
        if name == 'Body':
            field = field.with_type(pa.large_utf8())
        fields.append(field.with_name(name.lower()))
    return pa.schema(fields)


def load(con, config):
    """Create the table (Body full-text indexed with positions, for phrases), append the corpus
    in source order (time order), then optimize until settled."""
    import infino
    import pyarrow as pa
    import pyarrow.parquet as pq
    files = source_files()
    schema = table_schema(pq.ParquetFile(files[0]).schema_arrow)
    if TABLE in con.list_tables():
        con.drop_table(TABLE)
    spec = infino.IndexSpec().fts('body', analyzer=config['analyzer'], positions=True)
    table = con.create_table(TABLE, schema, spec)
    pending, rows = [], 0

    def flush():
        nonlocal pending, rows
        if pending:
            table.append(pa.Table.from_batches(pending, schema=schema))
            pending, rows = [], 0

    total = 0
    started = time.monotonic()
    for path in files:
        for batch in pq.ParquetFile(path).iter_batches(batch_size=65536, columns=COLUMNS):
            batch = pa.RecordBatch.from_arrays(
                [col.cast(field.type) for col, field in zip(batch.columns, schema)], schema=schema)
            pending.append(batch)
            rows += batch.num_rows
            total += batch.num_rows
            if rows >= config['append_rows']:
                flush()
                print(f'appended {total:,} rows in {time.monotonic() - started:.0f} s', flush=True)
    flush()
    print(f'appended {total:,} rows in {time.monotonic() - started:.0f} s; optimizing', flush=True)
    opts = infino.OptimizeOptions(target_superfile_size_mb=config['target_superfile_mb']) \
        if config['target_superfile_mb'] else None
    table.optimize(opts)
    print(f'optimized in {time.monotonic() - started:.0f} s', flush=True)
    count = con.query_sql(f'SELECT count(*) AS n FROM {TABLE}').column(0)[0].as_py()
    if count != total:
        raise RuntimeError(f'table holds {count:,} rows, appended {total:,}')


def data_size(config):
    """Bytes of every object under the table's root (data + index)."""
    import pyarrow.fs as pafs
    uri = config['uri']
    if '://' in uri:
        fs, path = pafs.FileSystem.from_uri(uri)
    else:
        fs, path = pafs.LocalFileSystem(), uri
    infos = fs.get_file_info(pafs.FileSelector(path, recursive=True))
    size = sum(i.size or 0 for i in infos if i.type == pafs.FileType.File)
    if not size:
        raise ValueError(f'nothing under {uri}')
    return size


# --- worker -------------------------------------------------------------------------------

def text_rows(table):
    """Result rows as lists of str/number/None. Timestamps are formatted by Arrow: Python's
    datetime holds microseconds and refuses the corpus's nanosecond values."""
    import pyarrow as pa
    columns = []
    for col in table.columns:
        if pa.types.is_timestamp(col.type) or pa.types.is_date(col.type):
            col = col.cast(pa.string())
        columns.append(col.to_pylist())
    return [list(r) for r in zip(*columns)]

def send(sock, message):
    sock.sendall((json.dumps(message, default=str) + '\n').encode())


class Worker(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def __init__(self, path, config):
        self.config = config
        self.con = connect(config)
        self.lock = threading.Lock()
        super().__init__(str(path), Handler)


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        worker = self.server
        try:
            request = json.loads(self.rfile.readline())
            command = request['command']
            if command == 'check':
                send(self.request, {'config': worker.config})
                return
            if command == 'stop':
                send(self.request, {'ok': True})
                threading.Thread(target=worker.shutdown, daemon=True).start()
                return
            if request.get('config') != worker.config:
                raise ValueError('worker configuration changed; run ./stop, then ./start')
            with worker.lock:
                if command == 'load':
                    load(worker.con, worker.config)
                    send(self.request, {'ok': True})
                elif command == 'query':
                    sql = expand(request['sql'])
                    # Execution and materializing the rows; not process startup or IPC.
                    start = time.perf_counter()
                    rows = text_rows(worker.con.query_sql(sql))
                    elapsed = time.perf_counter() - start
                    for i in range(0, len(rows), 1024):
                        send(self.request, {'rows': rows[i:i + 1024]})
                    send(self.request, {'elapsed': elapsed, 'row_count': len(rows)})
                else:
                    raise ValueError(f'unknown command: {command}')
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:
            try:
                send(self.request, {'error': str(exc)})
            except OSError:
                pass


def rpc(command, config=None, sql=None, timeout=None):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(timeout)
        sock.connect(str(state_dir() / 'worker.sock'))
        send(sock, {'command': command, 'config': config, 'sql': sql})
        with sock.makefile('r') as stream:
            for line in stream:
                message = json.loads(line)
                if 'error' in message:
                    raise RuntimeError(message['error'])
                yield message


def ping():
    return next(rpc('check', timeout=1))


def serve():
    state = state_dir()
    with (state / 'worker.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        lock.write(str(os.getpid())); lock.flush()
        path = state / 'worker.sock'
        path.unlink(missing_ok=True)
        worker = Worker(path, configuration())
        try:
            worker.serve_forever(poll_interval=0.05)
        finally:
            worker.server_close()
            path.unlink(missing_ok=True)


def worker_pid():
    """PID of the worker holding the lock, or None once it is released (process exited)."""
    path = state_dir() / 'worker.lock'
    if not path.exists():
        return None
    with path.open('r+') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            pid = lock.read().strip()
            return int(pid) if pid.isdigit() else -1
        fcntl.flock(lock, fcntl.LOCK_UN)
        return None


def stop():
    """Stop the worker and return once its process is gone. A query still running (one the
    driver's cap abandoned) cannot be interrupted, so after INFINO_STOP_TIMEOUT (5 s) the worker
    is killed."""
    if worker_pid() is None:
        (state_dir() / 'worker.sock').unlink(missing_ok=True)
        return
    try:
        list(rpc('stop', timeout=2))
    except (OSError, StopIteration, RuntimeError):
        pass
    deadline = time.monotonic() + float(os.environ.get('INFINO_STOP_TIMEOUT', '5'))
    while (pid := worker_pid()) is not None:
        if time.monotonic() >= deadline:
            if pid > 0:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            kill_deadline = time.monotonic() + 15
            while worker_pid() is not None:
                if time.monotonic() >= kill_deadline:
                    raise RuntimeError(f'worker {pid} did not exit after SIGKILL')
                time.sleep(0.05)
            break
        time.sleep(0.05)
    (state_dir() / 'worker.sock').unlink(missing_ok=True)


def start():
    config = configuration()
    try:
        existing = ping()
    except (OSError, StopIteration):
        existing = None
    if existing:
        if existing['config'] != config:
            raise ValueError('worker configuration changed; run ./stop, then ./start')
        return
    # A disk cache, when configured, starts empty on every start: a cold try reads the store.
    if config['cache_dir'] and os.environ.get('INFINO_KEEP_CACHE', 'no') != 'yes':
        shutil.rmtree(config['cache_dir'], ignore_errors=True)
        Path(config['cache_dir']).mkdir(parents=True, exist_ok=True)
    state = state_dir()
    with (state / 'worker.log').open('a') as log:
        child = subprocess.Popen([sys.executable, str(HERE / 'adapter.py'), 'serve'],
                                 stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                 start_new_session=True)
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        try:
            if ping()['config'] == config:
                return
        except (OSError, StopIteration):
            pass
        if child.poll() is not None:
            raise RuntimeError(f'worker failed to start; see {state / "worker.log"}')
        time.sleep(0.05)
    child.terminate()
    raise RuntimeError(f'worker startup timed out; see {state / "worker.log"}')


def cell(v):
    if v is None:
        return 'NULL'
    # One result row = one line.
    return str(v).replace('\\', '\\\\').replace('\t', '\\t').replace('\n', '\\n').replace('\r', '\\r')


def main():
    command = sys.argv[1]
    if command == 'serve':
        serve()
    elif command == 'start':
        start()
    elif command == 'stop':
        stop()
    elif command == 'check':
        if ping()['config'] != configuration():
            raise ValueError('worker configuration changed; run ./stop, then ./start')
    elif command == 'version':
        import infino
        c = configuration()
        storage = c['uri'].split('://')[0] if '://' in c['uri'] else 'local'
        cache = f"disk cache {c['cache_dir']}" if c['cache_dir'] else 'no disk cache'
        print(f"{infino.__version__} ({storage}, {cache}, analyzer={c['analyzer']})")
    elif command == 'data-size':
        print(data_size(configuration()))
    elif command == 'expand':
        print(expand(sys.stdin.read()))
    elif command in {'load', 'query'}:
        sql = sys.stdin.read() if command == 'query' else None
        if sql and sql.lstrip().startswith('UNSUPPORTED:'):
            print(sql.strip(), file=sys.stderr)
            return
        finished = False
        for message in rpc(command, configuration(), sql):
            if 'rows' in message:
                for row in message['rows']:
                    print('\t'.join(cell(v) for v in row))
            else:
                finished = True
                if 'elapsed' in message:
                    print(f'SEARCHBENCH_ROWS={message["row_count"]}', file=sys.stderr)
                    print(f'{message["elapsed"]:.9f}', file=sys.stderr)
        if not finished:
            raise RuntimeError('worker disconnected before completing the request')
    else:
        raise ValueError(f'unknown command: {command}')


if __name__ == '__main__':
    try:
        main()
    except (Exception, KeyboardInterrupt) as exc:
        print(f'infino: {exc}', file=sys.stderr)
        sys.exit(1)
