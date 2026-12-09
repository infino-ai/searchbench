//! Infino adapter for SearchBench, in Rust: one binary is the long-lived worker, the loader and the
//! query client.
//!
//! `./start` launches `serve`, a worker that holds one Infino connection; `./query` sends it SQL
//! over a Unix socket, so hot tries reuse the connection and a restart (`./stop`, `./start`) makes
//! the next try cold. The worker times `query_sql` plus formatting the result rows, and reports the
//! object-store requests and bytes the query caused (the connection's usage ledger: GETs, background
//! GETs and HEADs; hedged duplicate requests are not counted).
//!
//! Commands: serve, start, stop, check, version, data-size, state-dir, expand, load, query.

use std::{
    collections::BTreeSet,
    env,
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    os::unix::{
        fs::PermissionsExt,
        net::{UnixListener, UnixStream},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{self, Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

use arrow_cast::display::{ArrayFormatter, FormatOptions};
use infino::{
    CompactionSettings, ConnectOptions, Connection, FtsField, IndexSpec, OptimizeOptions,
    arrow_array::RecordBatch,
    arrow_schema::{DataType, Field, Schema},
    connect_with,
};
use parquet::arrow::{ProjectionMask, arrow_reader::ParquetRecordBatchReaderBuilder};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const TABLE: &str = "otel_logs";
/// The queried columns, as the corpus spells them. The table stores them lowercased: DataFusion
/// folds unquoted identifiers to lowercase, so queries keep the corpus spelling (Body, ServiceName).
const COLUMNS: [&str; 7] = ["Timestamp", "TraceId", "SeverityText", "SeverityNumber", "ServiceName", "Body", "ScopeName"];
/// Rows per message when streaming a result to the client.
const ROWS_PER_MESSAGE: usize = 1024;
/// Rows per batch read from the corpus.
const READ_BATCH_ROWS: usize = 65_536;

type Error = Box<dyn std::error::Error + Send + Sync>;
type Result<T> = std::result::Result<T, Error>;

fn err<T>(msg: impl Into<String>) -> Result<T> {
    Err(msg.into().into())
}

// --- configuration ------------------------------------------------------------------------

/// Everything that decides what the worker serves. A worker refuses a request carrying another
/// configuration: `./stop`, then `./start`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Config {
    uri: String,
    cache_dir: Option<String>,
    cache_budget_bytes: Option<u64>,
    analyzer: String,
    append_rows: usize,
    target_superfile_mb: Option<u64>,
}

fn adapter_dir() -> PathBuf {
    env::var_os("INFINO_ADAPTER_DIR").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

fn absolute(p: &str) -> String {
    let path = Path::new(p);
    let abs = if path.is_absolute() { path.to_path_buf() } else { env::current_dir().unwrap_or_default().join(path) };
    abs.to_string_lossy().into_owned()
}

fn env_num<T: std::str::FromStr>(name: &str) -> Result<Option<T>> {
    match env::var(name) {
        Ok(v) if !v.is_empty() => v.parse().map(Some).map_err(|_| format!("{name}={v:?} is not a number").into()),
        _ => Ok(None),
    }
}

fn configuration() -> Result<Config> {
    let uri = env::var("INFINO_URI")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| adapter_dir().join(".data").join("db").to_string_lossy().into_owned());
    let uri = if uri.contains("://") { uri } else { absolute(&uri) };
    Ok(Config {
        uri,
        cache_dir: env::var("INFINO_CACHE_DIR").ok().filter(|s| !s.is_empty()).map(|s| absolute(&s)),
        cache_budget_bytes: env_num("INFINO_CACHE_BUDGET_BYTES")?,
        analyzer: env::var("INFINO_ANALYZER").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "split_by_non_alpha".into()),
        append_rows: env_num("INFINO_APPEND_ROWS")?.unwrap_or(4_000_000),
        target_superfile_mb: env_num("INFINO_TARGET_SUPERFILE_MB")?,
    })
}

fn connect(config: &Config) -> Result<Connection> {
    let mut opts = ConnectOptions::new();
    if let Some(dir) = &config.cache_dir {
        opts = opts.with_cache_dir(dir);
        if let Some(b) = config.cache_budget_bytes {
            opts = opts.with_cache_budget_bytes(b);
        }
    }
    Ok(connect_with(&config.uri, opts)?)
}

/// One state directory per checkout, with a short path (AF_UNIX paths are short).
fn state_dir() -> Result<PathBuf> {
    let path = match env::var("INFINO_STATE_DIR") {
        Ok(p) if !p.is_empty() => PathBuf::from(p),
        _ => {
            // FNV-1a of the adapter directory: stable across runs, no extra dependency.
            let mut h: u64 = 0xcbf2_9ce4_8422_2325;
            for b in absolute(&adapter_dir().to_string_lossy()).bytes() {
                h = (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
            }
            let uid = Command::new("id").arg("-u").output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
            PathBuf::from(format!("/tmp/searchbench-infino-{uid}-{:012x}", h & 0xffff_ffff_ffff))
        }
    };
    fs::create_dir_all(&path)?;
    let meta = fs::symlink_metadata(&path)?;
    if meta.file_type().is_symlink() {
        return err(format!("unsafe worker state directory: {}", path.display()));
    }
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
    Ok(path)
}

// --- query macros -------------------------------------------------------------------------
// Token semantics follow the bench: tokens are the maximal ASCII alphanumeric runs of
// lower(Body). Fuzzy terms have no index form, so sb_fuzzy(Body, 'term', d) expands to an
// indexed ILIKE prefilter plus one regex over the tokens within Damerau-Levenshtein distance d.

const SEP: &str = "[^a-zA-Z0-9]";
const ALNUM: &str = "[a-zA-Z0-9]";
/// The "any token character" atom of an edit.
const ANY: char = '.';

fn ci(ch: char) -> String {
    if ch == ANY {
        ALNUM.to_string()
    } else if ch.is_ascii_alphabetic() {
        format!("[{}{}]", ch.to_ascii_lowercase(), ch.to_ascii_uppercase())
    } else {
        ch.to_string()
    }
}

/// Every atom list one edit from `atoms`: the atoms themselves, a deletion, a substitution, an
/// insertion, or an adjacent transposition.
fn ball1(atoms: &[char]) -> BTreeSet<Vec<char>> {
    let n = atoms.len();
    let mut out = BTreeSet::from([atoms.to_vec()]);
    for i in 0..n {
        out.insert([&atoms[..i], &atoms[i + 1..]].concat());
        out.insert([&atoms[..i], &[ANY], &atoms[i + 1..]].concat());
    }
    for i in 0..=n {
        out.insert([&atoms[..i], &[ANY], &atoms[i..]].concat());
    }
    for i in 0..n.saturating_sub(1) {
        out.insert([&atoms[..i], &[atoms[i + 1], atoms[i]], &atoms[i + 2..]].concat());
    }
    out
}

fn fuzzy_predicate(column: &str, term: &str, distance: usize) -> Result<String> {
    if !(1..=2).contains(&distance) || term.is_empty() || !term.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()) {
        return err("sb_fuzzy takes a lowercase alphanumeric term and distance 1 or 2");
    }
    let atoms: Vec<char> = term.chars().collect();
    let mut ball = ball1(&atoms);
    if distance == 2 {
        ball = ball.iter().flat_map(|b| ball1(b)).collect();
    }
    ball.remove(&Vec::new());
    let mut alternatives: Vec<String> = ball.iter().map(|b| b.iter().map(|&c| ci(c)).collect()).collect();
    alternatives.sort();
    alternatives.dedup();
    let regex = format!("(^|{SEP})({})($|{SEP})", alternatives.join("|"));
    // Prefilter: d edits (a transposition across a cut counts twice) leave at least one of
    // 2d+1 consecutive pieces of the term intact, so a matching row contains one of them.
    let pieces = 2 * distance + 1;
    let (size, extra) = (term.len() / pieces, term.len() % pieces);
    let mut parts = Vec::new();
    let mut at = 0;
    for i in 0..pieces {
        let width = size + usize::from(i < extra);
        parts.push(&term[at..at + width]);
        at += width;
    }
    let prefilter: Vec<String> = parts.iter().filter(|p| !p.is_empty()).map(|p| format!("{column} ILIKE '%{p}%'")).collect();
    Ok(format!("(({}) AND regexp_like({column}, '{regex}'))", prefilter.join(" OR ")))
}

fn expand(sql: &str) -> Result<String> {
    let re = Regex::new(r"sb_fuzzy\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*,\s*'([a-z0-9]+)'\s*,\s*([12])\s*\)").expect("valid regex");
    let mut out = String::new();
    let mut last = 0;
    for c in re.captures_iter(sql) {
        let m = c.get(0).expect("whole match");
        out.push_str(&sql[last..m.start()]);
        out.push_str(&fuzzy_predicate(&c[1], &c[2], c[3].parse()?)?);
        last = m.end();
    }
    out.push_str(&sql[last..]);
    Ok(out)
}

// --- load ---------------------------------------------------------------------------------

fn source_files() -> Result<Vec<PathBuf>> {
    let root = env::var("SEARCHBENCH_DATA_DIR").map_err(|_| "set SEARCHBENCH_DATA_DIR")?;
    let mut files: Vec<PathBuf> = fs::read_dir(&root)?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("part_") && n.ends_with(".parquet")))
        .collect();
    files.sort();
    if files.is_empty() {
        return err(format!("no part_*.parquet under {root}"));
    }
    Ok(files)
}

/// The table schema: the queried columns, lowercased; Body as LargeUtf8 (FTS columns are).
fn table_schema(source: &Schema) -> Result<Arc<Schema>> {
    let mut fields = Vec::new();
    for name in COLUMNS {
        let f = source.field_with_name(name)?;
        let dt = if name == "Body" { DataType::LargeUtf8 } else { f.data_type().clone() };
        fields.push(Field::new(name.to_lowercase(), dt, f.is_nullable()));
    }
    Ok(Arc::new(Schema::new(fields)))
}

/// Create the table (Body full-text indexed with positions, for phrases), append the corpus in
/// source order (time order), then optimize until settled.
fn load(conn: &Connection, config: &Config) -> Result<()> {
    let files = source_files()?;
    let first = ParquetRecordBatchReaderBuilder::try_new(File::open(&files[0])?)?;
    let schema = table_schema(first.schema())?;
    drop(first);
    if conn.list_tables()?.iter().any(|t| t == TABLE) {
        conn.drop_table(TABLE, true)?;
    }
    let spec = IndexSpec::new().fts(FtsField::new("body").analyzer(config.analyzer.as_str()).positions(true));
    let table = conn.create_table(TABLE, Arc::clone(&schema), spec)?;
    let started = Instant::now();
    let (mut pending, mut rows, mut total) = (Vec::<RecordBatch>::new(), 0usize, 0usize);
    let flush = |pending: &mut Vec<RecordBatch>| -> Result<()> {
        if !pending.is_empty() {
            let batch = arrow_select::concat::concat_batches(&schema, pending.iter())?;
            table.append(&batch, None)?;
            pending.clear();
        }
        Ok(())
    };
    for path in &files {
        let builder = ParquetRecordBatchReaderBuilder::try_new(File::open(path)?)?;
        let mask = ProjectionMask::columns(builder.parquet_schema(), COLUMNS);
        for batch in builder.with_projection(mask).with_batch_size(READ_BATCH_ROWS).build()? {
            let batch = batch?;
            let mut cols = Vec::with_capacity(COLUMNS.len());
            for (name, field) in COLUMNS.iter().zip(schema.fields()) {
                let col = batch.column_by_name(name).ok_or_else(|| format!("{} has no column {name}", path.display()))?;
                cols.push(arrow_cast::cast(col, field.data_type())?);
            }
            let batch = RecordBatch::try_new(Arc::clone(&schema), cols)?;
            rows += batch.num_rows();
            total += batch.num_rows();
            pending.push(batch);
            if rows >= config.append_rows {
                flush(&mut pending)?;
                rows = 0;
                println!("appended {total} rows in {:.0} s", started.elapsed().as_secs_f64());
            }
        }
    }
    flush(&mut pending)?;
    println!("appended {total} rows in {:.0} s; optimizing", started.elapsed().as_secs_f64());
    let mut settings = CompactionSettings::default();
    if let Some(mb) = config.target_superfile_mb {
        settings.target_superfile_size_mb = mb;
    }
    table.optimize(&OptimizeOptions::compact(settings))?;
    println!("optimized in {:.0} s", started.elapsed().as_secs_f64());
    let batches = conn.query_sql(&format!("SELECT count(*) AS n FROM {TABLE}"))?;
    let count = ArrayFormatter::try_new(batches[0].column(0).as_ref(), &FormatOptions::default())?.value(0).to_string();
    if count != total.to_string() {
        return err(format!("table holds {count} rows, appended {total}"));
    }
    Ok(())
}

/// Bytes of every object under the table root (data + index).
fn data_size(config: &Config) -> Result<u64> {
    let size = if let Some(rest) = config.uri.strip_prefix("s3://") {
        let out = Command::new("aws").args(["s3", "ls", "--recursive", "--summarize", &format!("s3://{rest}/")]).output()?;
        if !out.status.success() {
            return err(String::from_utf8_lossy(&out.stderr).into_owned());
        }
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .find_map(|l| l.trim().strip_prefix("Total Size:").map(|v| v.trim().parse::<u64>()))
            .transpose()?
            .unwrap_or(0)
    } else if config.uri.contains("://") {
        return err(format!("data-size: unsupported storage {}", config.uri));
    } else {
        fn walk(p: &Path) -> u64 {
            fs::read_dir(p).map(|d| d.filter_map(|e| e.ok()).map(|e| {
                let m = e.metadata();
                match m {
                    Ok(m) if m.is_dir() => walk(&e.path()),
                    Ok(m) => m.len(),
                    Err(_) => 0,
                }
            }).sum()).unwrap_or(0)
        }
        walk(Path::new(&config.uri))
    };
    if size == 0 {
        return err(format!("nothing under {}", config.uri));
    }
    Ok(size)
}

// --- worker -------------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
struct Request {
    command: String,
    config: Option<Config>,
    sql: Option<String>,
}

fn send(stream: &mut UnixStream, message: &Value) -> Result<()> {
    let mut line = serde_json::to_vec(message)?;
    line.push(b'\n');
    stream.write_all(&line)?;
    Ok(())
}

/// One result row = one line: tab-separated cells, NULL for a null, escapes for tab, newline,
/// carriage return and backslash.
fn format_rows(batches: &[RecordBatch]) -> Result<Vec<String>> {
    let opts = FormatOptions::default().with_null("NULL");
    let mut out = Vec::new();
    for b in batches {
        let fmts: Vec<ArrayFormatter> = b.columns().iter().map(|c| ArrayFormatter::try_new(c.as_ref(), &opts)).collect::<std::result::Result<_, _>>()?;
        for r in 0..b.num_rows() {
            let cells: Vec<String> = fmts
                .iter()
                .map(|f| f.value(r).to_string().replace('\\', "\\\\").replace('\t', "\\t").replace('\n', "\\n").replace('\r', "\\r"))
                .collect();
            out.push(cells.join("\t"));
        }
    }
    Ok(out)
}

struct Worker {
    config: Config,
    conn: Mutex<Connection>,
}

fn handle(worker: &Worker, mut stream: UnixStream) -> Result<()> {
    let mut line = String::new();
    BufReader::new(stream.try_clone()?).read_line(&mut line)?;
    let req: Request = serde_json::from_str(&line)?;
    match req.command.as_str() {
        "check" => return send(&mut stream, &json!({"config": worker.config})),
        "stop" => {
            send(&mut stream, &json!({"ok": true}))?;
            process::exit(0);
        }
        _ => {}
    }
    if req.config.as_ref() != Some(&worker.config) {
        return err("worker configuration changed; run ./stop, then ./start");
    }
    let conn = worker.conn.lock().unwrap_or_else(|p| p.into_inner());
    match req.command.as_str() {
        "load" => {
            load(&conn, &worker.config)?;
            send(&mut stream, &json!({"ok": true}))
        }
        "query" => {
            let sql = expand(req.sql.as_deref().unwrap_or_default())?;
            let meter = conn.usage_meter();
            let before = meter.snapshot();
            // Execution and formatting the rows; not process startup or IPC.
            let start = Instant::now();
            let rows = format_rows(&conn.query_sql(&sql)?)?;
            let elapsed = start.elapsed().as_secs_f64();
            let io = meter.snapshot().since(&before);
            for chunk in rows.chunks(ROWS_PER_MESSAGE) {
                send(&mut stream, &json!({"rows": chunk}))?;
            }
            send(&mut stream, &json!({
                "elapsed": elapsed,
                "row_count": rows.len(),
                "gets": io.get_count + io.bg_get_count + io.head_count,
                "bytes": io.get_bytes + io.bg_get_bytes,
            }))
        }
        other => err(format!("unknown command: {other}")),
    }
}

fn serve() -> Result<()> {
    let state = state_dir()?;
    let lock = OpenOptions::new().create(true).truncate(false).write(true).open(state.join("worker.lock"))?;
    lock.try_lock().map_err(|_| "another worker holds the lock")?;
    fs::write(state.join("worker.pid"), process::id().to_string())?;
    let sock = state.join("worker.sock");
    let _ = fs::remove_file(&sock);
    let config = configuration()?;
    let worker = Arc::new(Worker { conn: Mutex::new(connect(&config)?), config });
    let listener = UnixListener::bind(&sock)?;
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let worker = Arc::clone(&worker);
        thread::spawn(move || {
            let mut reply = stream.try_clone().ok();
            if let Err(e) = handle(&worker, stream)
                && let Some(s) = reply.as_mut()
            {
                let _ = send(s, &json!({"error": e.to_string()}));
            }
        });
    }
    drop(lock);
    Ok(())
}

/// Send one request; call `on` for every reply line. Fails on an error reply.
fn rpc(command: &str, config: Option<&Config>, sql: Option<&str>, timeout: Option<Duration>, mut on: impl FnMut(Value) -> Result<()>) -> Result<()> {
    let mut stream = UnixStream::connect(state_dir()?.join("worker.sock"))?;
    stream.set_read_timeout(timeout)?;
    send(&mut stream, &json!({"command": command, "config": config, "sql": sql}))?;
    for line in BufReader::new(stream).lines() {
        let v: Value = serde_json::from_str(&line?)?;
        if let Some(e) = v.get("error") {
            return err(e.as_str().unwrap_or_default().to_string());
        }
        on(v)?;
    }
    Ok(())
}

fn ping() -> Option<Config> {
    let mut got = None;
    rpc("check", None, None, Some(Duration::from_secs(1)), |v| {
        got = serde_json::from_value(v["config"].clone()).ok();
        Ok(())
    })
    .ok()?;
    got
}

/// PID of the worker holding the lock, or None once it is released (process exited).
fn worker_pid() -> Result<Option<i64>> {
    let state = state_dir()?;
    let Ok(lock) = OpenOptions::new().write(true).open(state.join("worker.lock")) else { return Ok(None) };
    if lock.try_lock().is_ok() {
        return Ok(None);
    }
    Ok(Some(fs::read_to_string(state.join("worker.pid")).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(-1)))
}

/// Stop the worker and return once its process is gone. A query still running (one the driver's
/// cap abandoned) cannot be interrupted, so after INFINO_STOP_TIMEOUT (5 s) the worker is killed.
fn stop() -> Result<()> {
    let sock = state_dir()?.join("worker.sock");
    if worker_pid()?.is_none() {
        let _ = fs::remove_file(&sock);
        return Ok(());
    }
    let _ = rpc("stop", None, None, Some(Duration::from_secs(2)), |_| Ok(()));
    let wait: f64 = env_num("INFINO_STOP_TIMEOUT")?.unwrap_or(5.0);
    let deadline = Instant::now() + Duration::from_secs_f64(wait);
    while let Some(pid) = worker_pid()? {
        if Instant::now() >= deadline {
            if pid > 0 {
                let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
            }
            let kill_deadline = Instant::now() + Duration::from_secs(15);
            while worker_pid()?.is_some() {
                if Instant::now() >= kill_deadline {
                    return err(format!("worker {pid} did not exit after SIGKILL"));
                }
                thread::sleep(Duration::from_millis(50));
            }
            break;
        }
        thread::sleep(Duration::from_millis(50));
    }
    let _ = fs::remove_file(&sock);
    Ok(())
}

fn start() -> Result<()> {
    let config = configuration()?;
    if let Some(existing) = ping() {
        if existing != config {
            return err("worker configuration changed; run ./stop, then ./start");
        }
        return Ok(());
    }
    // A disk cache, when configured, starts empty on every start: a cold try reads the store.
    if let Some(dir) = &config.cache_dir
        && env::var("INFINO_KEEP_CACHE").as_deref() != Ok("yes")
    {
        let _ = fs::remove_dir_all(dir);
        fs::create_dir_all(dir)?;
    }
    let state = state_dir()?;
    let log = OpenOptions::new().create(true).append(true).open(state.join("worker.log"))?;
    let mut child = Command::new(env::current_exe()?)
        .arg("serve")
        .stdin(Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log)
        .process_group(0)
        .spawn()?;
    let deadline = Instant::now() + Duration::from_secs(60);
    while Instant::now() < deadline {
        if ping().as_ref() == Some(&config) {
            return Ok(());
        }
        if child.try_wait()?.is_some() {
            return err(format!("worker failed to start; see {}", state.join("worker.log").display()));
        }
        thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    err(format!("worker startup timed out; see {}", state.join("worker.log").display()))
}

fn version(config: &Config) -> String {
    let storage = config.uri.split_once("://").map(|(s, _)| s).unwrap_or("local");
    let cache = config.cache_dir.as_ref().map(|d| format!("disk cache {d}")).unwrap_or_else(|| "no disk cache".into());
    let build = env::var("INFINO_BUILD").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "main".into());
    format!("{build} ({storage}, {cache}, analyzer={})", config.analyzer)
}

fn run() -> Result<()> {
    let command = env::args().nth(1).ok_or("usage: infino-searchbench <command>")?;
    match command.as_str() {
        "serve" => serve(),
        "start" => start(),
        "stop" => stop(),
        "check" => match ping() {
            Some(c) if c == configuration()? => Ok(()),
            Some(_) => err("worker configuration changed; run ./stop, then ./start"),
            None => err("worker not running"),
        },
        "version" => {
            println!("{}", version(&configuration()?));
            Ok(())
        }
        "state-dir" => {
            println!("{}", state_dir()?.display());
            Ok(())
        }
        "data-size" => {
            println!("{}", data_size(&configuration()?)?);
            Ok(())
        }
        "expand" => {
            let mut sql = String::new();
            std::io::stdin().read_to_string(&mut sql)?;
            println!("{}", expand(&sql)?);
            Ok(())
        }
        "load" | "query" => {
            let sql = if command == "query" {
                let mut s = String::new();
                std::io::stdin().read_to_string(&mut s)?;
                if s.trim_start().starts_with("UNSUPPORTED:") {
                    eprintln!("{}", s.trim());
                    return Ok(());
                }
                Some(s)
            } else {
                None
            };
            let config = configuration()?;
            let mut finished = false;
            let stdout = std::io::stdout();
            let mut out = stdout.lock();
            rpc(&command, Some(&config), sql.as_deref(), None, |v| {
                if let Some(rows) = v.get("rows").and_then(Value::as_array) {
                    for r in rows {
                        writeln!(out, "{}", r.as_str().unwrap_or_default())?;
                    }
                } else {
                    finished = true;
                    if let Some(e) = v.get("elapsed").and_then(Value::as_f64) {
                        out.flush()?;
                        eprintln!("SEARCHBENCH_ROWS={}", v["row_count"]);
                        eprintln!("SEARCHBENCH_S3={},{}", v["gets"], v["bytes"]);
                        eprintln!("{e:.9}");
                    }
                }
                Ok(())
            })?;
            if !finished {
                return err("worker disconnected before completing the request");
            }
            Ok(())
        }
        other => err(format!("unknown command: {other}")),
    }
}

fn main() {
    if let Err(e) = run() {
        eprintln!("infino: {e}");
        process::exit(1);
    }
}
