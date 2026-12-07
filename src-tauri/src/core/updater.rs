use crate::{config::Config, singleton, utils::dirs};
use anyhow::{Context as _, Result};
use chrono::Utc;
use clash_verge_logging::{Type, logging};
use futures::StreamExt as _;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
    time::Duration,
};
use tauri_plugin_updater::{Update, UpdaterExt as _};
use tokio_util::sync::CancellationToken;

pub struct SilentUpdater {
    update_ready: AtomicBool,
    manual_cancel: Mutex<Option<CancellationToken>>,
    background_cancel: Mutex<Option<CancellationToken>>,
}

singleton!(SilentUpdater, SILENT_UPDATER);

impl SilentUpdater {
    const fn new() -> Self {
        Self {
            update_ready: AtomicBool::new(false),
            manual_cancel: Mutex::new(None),
            background_cancel: Mutex::new(None),
        }
    }

    pub fn is_update_ready(&self) -> bool {
        self.update_ready.load(Ordering::Acquire)
    }
}

#[derive(Serialize, Deserialize, specta::Type)]
struct UpdateCacheMeta {
    version: String,
    downloaded_at: String,
}

impl SilentUpdater {
    fn cache_dir() -> Result<PathBuf> {
        Ok(dirs::app_home_dir()?.join("update_cache"))
    }

    fn write_cache(bytes: &[u8], version: &str) -> Result<()> {
        let cache_dir = Self::cache_dir()?;
        std::fs::create_dir_all(&cache_dir)
            .with_context(|| format!("failed to create update cache directory {}", cache_dir.display()))?;

        let bin_path = cache_dir.join("pending_update.bin");
        std::fs::write(&bin_path, bytes)
            .with_context(|| format!("failed to write update cache {}", bin_path.display()))?;

        let meta = UpdateCacheMeta {
            version: version.to_string(),
            downloaded_at: Utc::now().to_rfc3339(),
        };
        let meta_path = cache_dir.join("pending_update.json");
        std::fs::write(&meta_path, serde_json::to_string_pretty(&meta)?)
            .with_context(|| format!("failed to write update metadata {}", meta_path.display()))?;

        logging!(
            info,
            Type::System,
            "Update cache written: version={}, size={} bytes",
            version,
            bytes.len()
        );
        Ok(())
    }

    fn read_cache_bytes() -> Result<Vec<u8>> {
        let bin_path = Self::cache_dir()?.join("pending_update.bin");
        std::fs::read(&bin_path).with_context(|| format!("failed to read update cache {}", bin_path.display()))
    }

    fn read_cache_meta() -> Result<UpdateCacheMeta> {
        let meta_path = Self::cache_dir()?.join("pending_update.json");
        let content = std::fs::read_to_string(meta_path)?;
        Ok(serde_json::from_str(&content)?)
    }

    fn delete_cache() {
        if let Ok(cache_dir) = Self::cache_dir()
            && cache_dir.exists()
        {
            if let Err(e) = std::fs::remove_dir_all(&cache_dir) {
                logging!(
                    warn,
                    Type::System,
                    "Failed to delete update cache {}: {e}",
                    cache_dir.display()
                );
            } else {
                logging!(info, Type::System, "Update cache deleted");
            }
        }
    }

    /// Returns the cached installer for `update`, deleting a cache that does not match it.
    fn verified_cache(app_handle: &tauri::AppHandle, update: &Update) -> Option<Vec<u8>> {
        let meta = Self::read_cache_meta().ok()?;
        let bytes = if meta.version == update.version {
            Self::read_cache_bytes().and_then(|bytes| {
                verify_signature(app_handle, &bytes, &update.signature, &update.version)?;
                Ok(bytes)
            })
        } else {
            Err(anyhow::anyhow!("server offers v{}", update.version))
        };
        match bytes {
            Ok(bytes) => Some(bytes),
            Err(e) => {
                logging!(
                    info,
                    Type::System,
                    "Update cache v{} is unusable: {e:#}, cleaning up",
                    meta.version
                );
                Self::delete_cache();
                None
            }
        }
    }
}

/// The cache directory is user-writable and feeds an elevated installer, so it is re-verified
/// with the same rules `Update::download` applies.
fn verify_signature(app_handle: &tauri::AppHandle, bytes: &[u8], signature: &str, version: &str) -> Result<()> {
    use base64::Engine as _;

    let decode = |value: &str| -> Result<String> {
        Ok(String::from_utf8(
            base64::engine::general_purpose::STANDARD.decode(value)?,
        )?)
    };
    let config: tauri_plugin_updater::Config = serde_json::from_value(
        app_handle
            .config()
            .plugins
            .0
            .get("updater")
            .cloned()
            .context("updater is not configured")?,
    )?;

    let public_key = minisign_verify::PublicKey::decode(&decode(&config.pubkey)?)?;
    let signature = minisign_verify::Signature::decode(&decode(signature)?)?;
    public_key
        .verify(bytes, &signature, true)
        .context("signature mismatch")?;

    match signature
        .trusted_comment()
        .split('\t')
        .find_map(|field| field.strip_prefix("version:"))
    {
        Some(signed) => anyhow::ensure!(
            signed.trim_start_matches('v') == version,
            "signed for v{signed}, not v{version}"
        ),
        None => anyhow::ensure!(!config.require_signed_version, "signature carries no version"),
    }
    Ok(())
}

pub fn is_build_to_stable(current: &str, remote: &str) -> bool {
    let Some((base, build)) = current.trim_start_matches('v').split_once('+') else {
        return false;
    };
    !build.is_empty() && !base.contains('-') && base == remote.trim_start_matches('v')
}

/// Compares numeric version components after stripping version suffixes.
fn version_lte(a: &str, b: &str) -> bool {
    let parse = |v: &str| -> Vec<u64> {
        v.trim_start_matches('v')
            .split(['-', '+'])
            .next()
            .unwrap_or("0")
            .split('.')
            .filter_map(|part| part.parse::<u64>().ok())
            .collect()
    };

    let a_parts = parse(a);
    let b_parts = parse(b);
    let len = a_parts.len().max(b_parts.len());

    for i in 0..len {
        let av = a_parts.get(i).copied().unwrap_or(0);
        let bv = b_parts.get(i).copied().unwrap_or(0);
        if av < bv {
            return true;
        }
        if av > bv {
            return false;
        }
    }
    true // equal
}

/// Maps UI language to one of the three NSIS translations, defaulting to English.
#[cfg(target_os = "windows")]
fn nsis_language_id(app_language: &str) -> &'static str {
    match app_language {
        "zh" | "zhtw" => "2052", // SimpChinese
        "ru" => "1049",          // Russian
        _ => "1033",             // English
    }
}

/// Same wire shape as the updater plugin's JS `DownloadEvent`.
#[derive(Clone, Serialize, specta::Type)]
#[serde(tag = "event", content = "data")]
pub enum DownloadEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        content_length: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Progress {
        chunk_length: usize,
    },
    Finished,
}

#[derive(Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    pub version: String,
    pub body: Option<String>,
    pub date: Option<String>,
}

const MIRRORS: [&str; 2] = ["https://gh-proxy.org/", "https://ghfast.top/"];
const LEGACY_MIRRORS: [&str; 3] = ["https://update.hwdns.net/", "https://gh-proxy.org/", "https://ghfast.top/"];
const GITHUB_LATEST_MANIFEST: &str = "https://github.com/Jzay-828/ZayVerge/releases/latest/download/latest.json";
/// Hard upper bound for downloaded installer bytes to prevent OOM from rogue mirrors.
const MAX_UPDATE_BYTES: usize = 150 * 1024 * 1024;
/// Only abort an early-stage download (< 15% complete and > 4 MiB left) when another source is
/// available and throughput is below 300 KiB / 10s (~30 KB/s). Once past early startup or in
/// the tail chunks, any non-zero progress keeps going so finished progress is never discarded.
const EARLY_SLOW_FLOOR: u64 = 300 * 1024;
const EARLY_SLOW_CUTOFF_PCT: usize = 15;
const TAIL_PROTECT_REMAINING_BYTES: usize = 4 * 1024 * 1024;
const MAX_CONSECUTIVE_ZERO_WINDOWS: u32 = 2;
const PROGRESS_WINDOW: Duration = Duration::from_secs(10);
/// Multi-connection HTTP Range download parameters (6 independent TCP streams, 2 MiB work-stealing chunks).
const PARALLEL_WORKERS: usize = 6;
const RANGE_CHUNK_SIZE: usize = 2 * 1024 * 1024;
const MIN_PARALLEL_BYTES: usize = 4 * 1024 * 1024;
const PROBE_BYTES: usize = 65_536;

async fn local_proxy_url() -> Option<String> {
    let port = crate::config::MixedPort::effective().await;
    let addr = format!("127.0.0.1:{port}");
    if tokio::time::timeout(Duration::from_millis(200), tokio::net::TcpStream::connect(&addr))
        .await
        .is_ok_and(|res| res.is_ok())
    {
        Some(format!("http://{addr}"))
    } else {
        None
    }
}

/// Prioritizes local Clash proxy -> GitHub CDN when proxy is active, then domestic GitHub mirrors,
/// then direct GitHub as final fallback.
fn download_candidates(url: &tauri::Url, local_proxy: Option<&str>) -> Vec<(String, Option<String>)> {
    let origin = LEGACY_MIRRORS
        .iter()
        .find_map(|mirror| url.as_str().strip_prefix(mirror))
        .unwrap_or(url.as_str())
        .to_owned();

    let mut list: Vec<(String, Option<String>)> = Vec::new();
    let mut push_unique = |target: String, proxy: Option<String>| {
        if !list.iter().any(|(u, p)| u == &target && p == &proxy) {
            list.push((target, proxy));
        }
    };

    if origin.starts_with("https://github.com/") {
        if let Some(proxy) = local_proxy {
            push_unique(origin.clone(), Some(proxy.to_owned()));
        }
        for mirror in MIRRORS {
            push_unique(format!("{mirror}{origin}"), None);
        }
        push_unique(origin, None);
    } else {
        if let Some(proxy) = local_proxy {
            push_unique(url.as_str().to_owned(), Some(proxy.to_owned()));
        }
        push_unique(url.as_str().to_owned(), None);
    }

    list
}

fn parse_content_range_total(header_value: &str) -> Option<usize> {
    let total_str = header_value.trim().rsplit('/').next()?.trim();
    if total_str == "*" {
        return None;
    }
    total_str.parse::<usize>().ok().filter(|&n| n > 0)
}

fn build_updater_http_client(proxy_url: Option<&str>, http1_only: bool) -> std::result::Result<reqwest::Client, DownloadAttemptError> {
    let mut builder = reqwest::Client::builder()
        .use_rustls_tls()
        .no_gzip()
        .tcp_nodelay(true)
        .pool_max_idle_per_host(PARALLEL_WORKERS + 2)
        .user_agent("ZayVerge-Updater/1.2")
        .connect_timeout(Duration::from_secs(6));

    if http1_only {
        builder = builder.http1_only();
    }

    builder = match proxy_url {
        Some(p) => builder.proxy(
            reqwest::Proxy::all(p)
                .context("invalid local updater proxy")
                .map_err(DownloadAttemptError::Permanent)?,
        ),
        None => builder.no_proxy(),
    };

    builder
        .build()
        .context("failed to build updater HTTP client")
        .map_err(DownloadAttemptError::Permanent)
}

struct ProbeResult {
    idx: usize,
    resolved_url: String,
    total_len: Option<usize>,
    supports_range: bool,
    bytes_per_sec: f64,
}

async fn probe_candidate(idx: usize, url: &str, proxy_url: Option<&str>) -> Option<ProbeResult> {
    let client = build_updater_http_client(proxy_url, true).ok()?;
    let started = std::time::Instant::now();
    let resp = tokio::time::timeout(
        Duration::from_secs(4),
        client
            .get(url)
            .header(reqwest::header::RANGE, format!("bytes=0-{}", PROBE_BYTES - 1))
            .send(),
    )
    .await
    .ok()?
    .ok()?;

    let status = resp.status();
    if status != reqwest::StatusCode::PARTIAL_CONTENT && !status.is_success() {
        return None;
    }

    let resolved_url = resp.url().to_string();
    let supports_range = status == reqwest::StatusCode::PARTIAL_CONTENT;
    let total_len = if supports_range {
        resp.headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_content_range_total)
    } else {
        resp.content_length().map(|n| n as usize)
    };

    if total_len.is_some_and(|n| n > MAX_UPDATE_BYTES) {
        return None;
    }

    // Read up to 64 KB to measure real throughput rather than just TCP/header latency.
    let mut read_bytes: usize = 0;
    let mut stream = resp.bytes_stream();
    let _ = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(Ok(chunk)) = stream.next().await {
            read_bytes = read_bytes.saturating_add(chunk.len());
            if read_bytes >= PROBE_BYTES {
                break;
            }
        }
    })
    .await;

    if read_bytes < 4096 {
        return None;
    }

    let elapsed = started.elapsed().as_secs_f64().max(0.05);
    Some(ProbeResult {
        idx,
        resolved_url,
        total_len,
        supports_range,
        bytes_per_sec: (read_bytes as f64) / elapsed,
    })
}

enum DownloadAttemptError {
    EarlySlow(anyhow::Error),
    SlowOrTransient(anyhow::Error),
    Permanent(anyhow::Error),
}

#[derive(Debug, PartialEq, Eq)]
enum ProgressDecision {
    Continue,
    AbortStalled,
    AbortEarlySlow,
}

/// Evaluates one `PROGRESS_WINDOW` (10s) tick without ever discarding mid-download or tail-chunk progress.
const fn evaluate_progress_window(
    delta_bytes: u64,
    total_downloaded: u64,
    total_len: Option<usize>,
    allow_early_slow_abort: bool,
    consecutive_zero_windows: &mut u32,
) -> ProgressDecision {
    if delta_bytes == 0 {
        *consecutive_zero_windows = consecutive_zero_windows.saturating_add(1);
        if *consecutive_zero_windows >= MAX_CONSECUTIVE_ZERO_WINDOWS {
            return ProgressDecision::AbortStalled;
        }
        return ProgressDecision::Continue;
    }

    *consecutive_zero_windows = 0;

    if !allow_early_slow_abort || delta_bytes >= EARLY_SLOW_FLOOR {
        return ProgressDecision::Continue;
    }

    match total_len {
        Some(len) if len > 0 => {
            let downloaded = total_downloaded as usize;
            let remaining = len.saturating_sub(downloaded);
            let early_stage = downloaded.saturating_mul(100) < len.saturating_mul(EARLY_SLOW_CUTOFF_PCT);
            if early_stage && remaining > TAIL_PROTECT_REMAINING_BYTES {
                ProgressDecision::AbortEarlySlow
            } else {
                ProgressDecision::Continue
            }
        }
        _ => {
            // Unknown total length: only early-abort within the first 4 MiB.
            if total_downloaded < TAIL_PROTECT_REMAINING_BYTES as u64 {
                ProgressDecision::AbortEarlySlow
            } else {
                ProgressDecision::Continue
            }
        }
    }
}

/// Shared 2 MiB chunk state reused across Range-capable failover sources so progress never resets to 0%.
struct SharedChunkState {
    total_len: usize,
    chunk_count: usize,
    chunks: Mutex<Vec<Option<Vec<u8>>>>,
    reported_per_chunk: Mutex<Vec<usize>>,
    total_reported: AtomicU64,
    started_emitted: AtomicBool,
}

impl SharedChunkState {
    fn new(total_len: usize) -> Self {
        let chunk_count = total_len.div_ceil(RANGE_CHUNK_SIZE);
        Self {
            total_len,
            chunk_count,
            chunks: Mutex::new(vec![None; chunk_count]),
            reported_per_chunk: Mutex::new(vec![0; chunk_count]),
            total_reported: AtomicU64::new(0),
            started_emitted: AtomicBool::new(false),
        }
    }

    fn is_chunk_done(&self, idx: usize) -> bool {
        self.chunks.lock()[idx].is_some()
    }

    fn store_chunk(&self, idx: usize, data: Vec<u8>) {
        self.chunks.lock()[idx] = Some(data);
    }

    fn report_chunk_progress(&self, idx: usize, current_chunk_bytes: usize) -> usize {
        let mut reported = self.reported_per_chunk.lock();
        if current_chunk_bytes > reported[idx] {
            let delta = current_chunk_bytes - reported[idx];
            reported[idx] = current_chunk_bytes;
            self.total_reported.fetch_add(delta as u64, Ordering::Relaxed);
            delta
        } else {
            0
        }
    }

    fn total_reported_bytes(&self) -> u64 {
        self.total_reported.load(Ordering::Relaxed)
    }

    fn completed_chunk_count(&self) -> usize {
        self.chunks.lock().iter().filter(|c| c.is_some()).count()
    }

    fn assemble(&self) -> Option<Vec<u8>> {
        let guard = self.chunks.lock();
        if guard.iter().any(Option::is_none) {
            return None;
        }
        let mut bytes = Vec::with_capacity(self.total_len);
        for chunk in guard.iter() {
            if let Some(buf) = chunk {
                bytes.extend_from_slice(buf);
            }
        }
        (bytes.len() == self.total_len).then_some(bytes)
    }
}

/// Races all update sources concurrently (64 KB Range probe), orders them by real throughput,
/// then downloads using 6 parallel HTTP/1.1 Range work-stealing workers with cross-source chunk
/// resume (falling back to single-stream if Range is unsupported), and verifies the Ed25519
/// signature before accepting any bytes.
async fn download(
    app_handle: &tauri::AppHandle,
    update: &Update,
    on_event: impl Fn(DownloadEvent) + Sync,
) -> Result<Vec<u8>> {
    let local_proxy = local_proxy_url().await;
    let raw_candidates = download_candidates(&update.download_url, local_proxy.as_deref());

    // Concurrently probe all candidates (<= 7s wall clock) to pick the fastest live source first.
    let probe_futs = raw_candidates
        .iter()
        .enumerate()
        .map(|(idx, (url, proxy))| probe_candidate(idx, url, proxy.as_deref()));
    let mut probes: Vec<ProbeResult> = futures::future::join_all(probe_futs)
        .await
        .into_iter()
        .flatten()
        .collect();

    probes.sort_by(|a, b| {
        // Slightly prefer Range-capable sources when speeds are close, otherwise fastest wins.
        let score = |p: &ProbeResult| p.bytes_per_sec * if p.supports_range { 1.35 } else { 1.0 };
        score(b)
            .partial_cmp(&score(a))
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    // Build ordered attempt list: probed winners first (with resolved final URL + original fallback),
    // then unprobed fallbacks.
    struct RankedCandidate {
        url: String,
        original_url: String,
        proxy: Option<String>,
        total_len: Option<usize>,
        supports_range: bool,
    }

    let mut ranked: Vec<RankedCandidate> = Vec::with_capacity(raw_candidates.len());
    let mut probed_indices = std::collections::HashSet::new();
    for p in probes {
        probed_indices.insert(p.idx);
        let (orig_url, proxy) = &raw_candidates[p.idx];
        logging!(
            info,
            Type::System,
            "Update source probe: idx={} range={} speed={:.1} KB/s (proxy={})",
            p.idx,
            p.supports_range,
            p.bytes_per_sec / 1024.0,
            proxy.as_deref().unwrap_or("direct")
        );
        ranked.push(RankedCandidate {
            url: p.resolved_url,
            original_url: orig_url.clone(),
            proxy: proxy.clone(),
            total_len: p.total_len,
            supports_range: p.supports_range,
        });
    }
    for (idx, (url, proxy)) in raw_candidates.into_iter().enumerate() {
        if !probed_indices.contains(&idx) {
            ranked.push(RankedCandidate {
                original_url: url.clone(),
                url,
                proxy,
                total_len: None,
                supports_range: false,
            });
        }
    }

    let mut last_error = None;
    let mut early_slow_fallback: Option<usize> = None;
    let mut shared_chunks: Option<SharedChunkState> = None;

    for (idx, cand) in ranked.iter().enumerate() {
        let has_remaining_sources = idx + 1 < ranked.len() || early_slow_fallback.is_some();
        let use_parallel = cand.supports_range
            && cand.total_len.is_some_and(|n| n >= MIN_PARALLEL_BYTES && n <= MAX_UPDATE_BYTES);

        logging!(
            info,
            Type::System,
            "Downloading update v{} from {} (proxy={}, parallel={})",
            update.version,
            cand.url,
            cand.proxy.as_deref().unwrap_or("direct"),
            use_parallel
        );

        let res = if use_parallel
            && let Some(total_len) = cand.total_len
        {
            // Reuse completed chunks across mirrors/proxy when file sizes match so failover
            // continues seamlessly from current progress instead of restarting at 0%.
            if shared_chunks.as_ref().is_none_or(|s| s.total_len != total_len) {
                shared_chunks = Some(SharedChunkState::new(total_len));
            }
            if let Some(state) = shared_chunks.as_ref() {
                download_ranged(
                    app_handle,
                    update,
                    &cand.url,
                    &cand.original_url,
                    cand.proxy.as_deref(),
                    state,
                    has_remaining_sources,
                    &on_event,
                )
                .await
            } else {
                download_single_stream(
                    app_handle,
                    update,
                    &cand.original_url,
                    cand.proxy.as_deref(),
                    has_remaining_sources,
                    &on_event,
                )
                .await
            }
        } else {
            download_single_stream(
                app_handle,
                update,
                &cand.original_url,
                cand.proxy.as_deref(),
                has_remaining_sources,
                &on_event,
            )
            .await
        };

        match res {
            Ok(bytes) => {
                on_event(DownloadEvent::Finished);
                return Ok(bytes);
            }
            Err(DownloadAttemptError::EarlySlow(e)) => {
                logging!(
                    warn,
                    Type::System,
                    "Update download from {} switched early (slow start): {e:#}",
                    cand.url
                );
                if early_slow_fallback.is_none() {
                    early_slow_fallback = Some(idx);
                }
                last_error = Some(e);
            }
            Err(DownloadAttemptError::Permanent(e)) => {
                logging!(
                    warn,
                    Type::System,
                    "Update download from {} permanently failed: {e:#}",
                    cand.url
                );
                // If signature verification failed on a mixed chunk set, discard cached chunks
                // so the next candidate fetches a completely clean copy.
                if e.to_string().contains("signature") {
                    shared_chunks = None;
                }
                last_error = Some(e);
            }
            Err(DownloadAttemptError::SlowOrTransient(e)) => {
                logging!(warn, Type::System, "Update download from {} failed: {e:#}", cand.url);
                last_error = Some(e);
            }
        }
    }

    // If every source failed except one that was only skipped early for slow start, finish with it
    // unconditionally (no slow-speed cutoff, only 20s hard-stall detection).
    if let Some(idx) = early_slow_fallback {
        let cand = &ranked[idx];
        logging!(
            info,
            Type::System,
            "Completing update v{} using best available source {} without slow-start cutoff",
            update.version,
            cand.original_url
        );
        let res = if cand.supports_range
            && let Some(total_len) = cand.total_len
            && total_len >= MIN_PARALLEL_BYTES
            && total_len <= MAX_UPDATE_BYTES
        {
            if shared_chunks.as_ref().is_none_or(|s| s.total_len != total_len) {
                shared_chunks = Some(SharedChunkState::new(total_len));
            }
            if let Some(state) = shared_chunks.as_ref() {
                download_ranged(
                    app_handle,
                    update,
                    &cand.original_url,
                    &cand.original_url,
                    cand.proxy.as_deref(),
                    state,
                    false,
                    &on_event,
                )
                .await
            } else {
                download_single_stream(
                    app_handle,
                    update,
                    &cand.original_url,
                    cand.proxy.as_deref(),
                    false,
                    &on_event,
                )
                .await
            }
        } else {
            download_single_stream(
                app_handle,
                update,
                &cand.original_url,
                cand.proxy.as_deref(),
                false,
                &on_event,
            )
            .await
        };

        match res {
            Ok(bytes) => {
                on_event(DownloadEvent::Finished);
                return Ok(bytes);
            }
            Err(DownloadAttemptError::Permanent(e)
            | DownloadAttemptError::SlowOrTransient(e)
            | DownloadAttemptError::EarlySlow(e)) => {
                last_error = Some(e);
            }
        }
    }

    Err(last_error.unwrap_or_else(|| anyhow::anyhow!("no update download source")))
}

#[allow(clippy::too_many_arguments)]
async fn download_ranged(
    app_handle: &tauri::AppHandle,
    update: &Update,
    url: &str,
    original_url: &str,
    proxy_url: Option<&str>,
    state: &SharedChunkState,
    allow_early_slow_abort: bool,
    on_event: &(impl Fn(DownloadEvent) + Sync),
) -> std::result::Result<Vec<u8>, DownloadAttemptError> {
    let total_len = state.total_len;
    if total_len > MAX_UPDATE_BYTES {
        return Err(DownloadAttemptError::Permanent(anyhow::anyhow!(
            "update payload exceeds safety limit ({MAX_UPDATE_BYTES} bytes)"
        )));
    }

    let client = build_updater_http_client(proxy_url, true)?;
    if !state.started_emitted.swap(true, Ordering::AcqRel) {
        on_event(DownloadEvent::Started {
            content_length: Some(total_len as u64),
        });
    } else {
        logging!(
            info,
            Type::System,
            "Resuming update download across source: {}/{} chunks already completed",
            state.completed_chunk_count(),
            state.chunk_count
        );
    }

    let chunk_count = state.chunk_count;
    let next_chunk = std::sync::atomic::AtomicUsize::new(0);
    let worker_count = PARALLEL_WORKERS.min(chunk_count).max(1);

    {
        let workers_fut = async {
            let mut futs = Vec::with_capacity(worker_count);
            for _ in 0..worker_count {
                let client = client.clone();
                let next_chunk_ref = &next_chunk;
                futs.push(async move {
                    loop {
                        let chunk_idx = next_chunk_ref.fetch_add(1, Ordering::Relaxed);
                        if chunk_idx >= chunk_count {
                            return Ok::<(), DownloadAttemptError>(());
                        }
                        if state.is_chunk_done(chunk_idx) {
                            continue;
                        }
                        let start = chunk_idx * RANGE_CHUNK_SIZE;
                        let end = (start + RANGE_CHUNK_SIZE - 1).min(total_len - 1);
                        let expected_len = end - start + 1;

                        let mut last_chunk_err: Option<DownloadAttemptError> = None;
                        let mut active_url = url;

                        for attempt in 0..3 {
                            let resp_res = tokio::time::timeout(
                                Duration::from_secs(12),
                                client
                                    .get(active_url)
                                    .header(reqwest::header::RANGE, format!("bytes={start}-{end}"))
                                    .send(),
                            )
                            .await;

                            let resp = match resp_res {
                                Ok(Ok(r)) => r,
                                Ok(Err(e)) => {
                                    last_chunk_err = Some(DownloadAttemptError::SlowOrTransient(e.into()));
                                    active_url = original_url;
                                    tokio::time::sleep(Duration::from_millis(250 * (attempt + 1))).await;
                                    continue;
                                }
                                Err(_) => {
                                    last_chunk_err = Some(DownloadAttemptError::SlowOrTransient(anyhow::anyhow!(
                                        "chunk {chunk_idx} header timeout"
                                    )));
                                    active_url = original_url;
                                    continue;
                                }
                            };

                            let status = resp.status();
                            if status != reqwest::StatusCode::PARTIAL_CONTENT {
                                // Presigned CDN URLs can expire on slow networks: retry via original_url once.
                                if active_url != original_url {
                                    active_url = original_url;
                                    last_chunk_err = Some(DownloadAttemptError::SlowOrTransient(anyhow::anyhow!(
                                        "chunk {chunk_idx} resolved URL returned HTTP {}, retrying original URL",
                                        status.as_u16()
                                    )));
                                    continue;
                                }
                                let err = anyhow::anyhow!("chunk {chunk_idx} unexpected HTTP status {}", status.as_u16());
                                if status.is_client_error() && status.as_u16() != 429 && status.as_u16() != 408 {
                                    return Err(DownloadAttemptError::Permanent(err));
                                }
                                last_chunk_err = Some(DownloadAttemptError::SlowOrTransient(err));
                                tokio::time::sleep(Duration::from_millis(300 * (attempt + 1))).await;
                                continue;
                            }

                            let mut buf = Vec::with_capacity(expected_len);
                            let mut stream = resp.bytes_stream();
                            let mut read_ok = true;

                            loop {
                                match tokio::time::timeout(Duration::from_secs(18), stream.next()).await {
                                    Ok(Some(Ok(part))) => {
                                        if buf.len().saturating_add(part.len()) > expected_len {
                                            last_chunk_err = Some(DownloadAttemptError::SlowOrTransient(anyhow::anyhow!(
                                                "chunk {chunk_idx} exceeded expected length"
                                            )));
                                            read_ok = false;
                                            break;
                                        }
                                        buf.extend_from_slice(&part);
                                        let delta = state.report_chunk_progress(chunk_idx, buf.len());
                                        if delta > 0 {
                                            on_event(DownloadEvent::Progress { chunk_length: delta });
                                        }
                                    }
                                    Ok(Some(Err(e))) => {
                                        last_chunk_err = Some(DownloadAttemptError::SlowOrTransient(e.into()));
                                        read_ok = false;
                                        break;
                                    }
                                    Ok(None) => break,
                                    Err(_) => {
                                        last_chunk_err = Some(DownloadAttemptError::SlowOrTransient(anyhow::anyhow!(
                                            "chunk {chunk_idx} stream stalled"
                                        )));
                                        read_ok = false;
                                        break;
                                    }
                                }
                            }

                            if read_ok && buf.len() == expected_len {
                                state.store_chunk(chunk_idx, buf);
                                last_chunk_err = None;
                                break;
                            }
                            if read_ok && buf.len() != expected_len {
                                last_chunk_err = Some(DownloadAttemptError::SlowOrTransient(anyhow::anyhow!(
                                    "chunk {chunk_idx} truncated ({}/{expected_len} bytes)",
                                    buf.len()
                                )));
                            }
                            tokio::time::sleep(Duration::from_millis(250 * (attempt + 1))).await;
                        }

                        if let Some(err) = last_chunk_err {
                            return Err(err);
                        }
                    }
                });
            }
            futures::future::try_join_all(futs).await?;
            Ok::<(), DownloadAttemptError>(())
        };

        tokio::pin!(workers_fut);
        let mut seen = state.total_reported_bytes();
        let mut consecutive_zero = 0u32;
        loop {
            tokio::select! {
                result = &mut workers_fut => {
                    result?;
                    break;
                }
                () = tokio::time::sleep(PROGRESS_WINDOW) => {
                    let total = state.total_reported_bytes();
                    let delta = total.saturating_sub(seen);
                    seen = total;
                    match evaluate_progress_window(
                        delta,
                        total,
                        Some(total_len),
                        allow_early_slow_abort,
                        &mut consecutive_zero,
                    ) {
                        ProgressDecision::Continue => {}
                        ProgressDecision::AbortEarlySlow => {
                            return Err(DownloadAttemptError::EarlySlow(anyhow::anyhow!(
                                "only {delta} bytes in {PROGRESS_WINDOW:?} at early stage"
                            )));
                        }
                        ProgressDecision::AbortStalled => {
                            return Err(DownloadAttemptError::SlowOrTransient(anyhow::anyhow!(
                                "stalled: 0 bytes over {}s",
                                PROGRESS_WINDOW.as_secs() * u64::from(MAX_CONSECUTIVE_ZERO_WINDOWS)
                            )));
                        }
                    }
                }
            }
        }
    }

    let Some(bytes) = state.assemble() else {
        return Err(DownloadAttemptError::SlowOrTransient(anyhow::anyhow!(
            "incomplete chunks after parallel download ({}/{chunk_count})",
            state.completed_chunk_count()
        )));
    };

    verify_signature(app_handle, &bytes, &update.signature, &update.version)
        .context("downloaded installer failed signature verification")
        .map_err(DownloadAttemptError::Permanent)?;

    Ok(bytes)
}

async fn download_single_stream(
    app_handle: &tauri::AppHandle,
    update: &Update,
    url: &str,
    proxy_url: Option<&str>,
    allow_early_slow_abort: bool,
    on_event: &(impl Fn(DownloadEvent) + Sync),
) -> std::result::Result<Vec<u8>, DownloadAttemptError> {
    let client = build_updater_http_client(proxy_url, false)?;
    let resp = tokio::time::timeout(Duration::from_secs(12), client.get(url).send())
        .await
        .context("timed out waiting for response headers")
        .map_err(DownloadAttemptError::SlowOrTransient)?
        .map_err(|e| DownloadAttemptError::SlowOrTransient(e.into()))?;

    let status = resp.status();
    if !status.is_success() {
        let err = anyhow::anyhow!("unexpected HTTP status {}", status.as_u16());
        return Err(if status.is_client_error() && status.as_u16() != 429 && status.as_u16() != 408 {
            DownloadAttemptError::Permanent(err)
        } else {
            DownloadAttemptError::SlowOrTransient(err)
        });
    }

    let content_length = resp.content_length();
    if content_length.is_some_and(|len| len as usize > MAX_UPDATE_BYTES) {
        return Err(DownloadAttemptError::Permanent(anyhow::anyhow!(
            "update payload exceeds safety limit ({MAX_UPDATE_BYTES} bytes)"
        )));
    }
    on_event(DownloadEvent::Started { content_length });

    let mut bytes = Vec::with_capacity(content_length.unwrap_or(0).min(MAX_UPDATE_BYTES as u64) as usize);
    let received = AtomicU64::new(0);
    let mut stream = resp.bytes_stream();

    let fetch = async {
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.context("stream read error")?;
            let len = chunk.len();
            if bytes.len().saturating_add(len) > MAX_UPDATE_BYTES {
                anyhow::bail!("update stream exceeded safety limit ({MAX_UPDATE_BYTES} bytes)");
            }
            bytes.extend_from_slice(&chunk);
            received.fetch_add(len as u64, Ordering::Relaxed);
            on_event(DownloadEvent::Progress { chunk_length: len });
        }
        Ok::<(), anyhow::Error>(())
    };

    tokio::pin!(fetch);
    let mut seen = 0;
    let mut consecutive_zero = 0u32;
    let total_len_usize = content_length.map(|n| n as usize);
    loop {
        tokio::select! {
            result = &mut fetch => {
                result.map_err(DownloadAttemptError::SlowOrTransient)?;
                break;
            }
            () = tokio::time::sleep(PROGRESS_WINDOW) => {
                let total = received.load(Ordering::Relaxed);
                let delta = total.saturating_sub(seen);
                seen = total;
                match evaluate_progress_window(
                    delta,
                    total,
                    total_len_usize,
                    allow_early_slow_abort,
                    &mut consecutive_zero,
                ) {
                    ProgressDecision::Continue => {}
                    ProgressDecision::AbortEarlySlow => {
                        return Err(DownloadAttemptError::EarlySlow(anyhow::anyhow!(
                            "only {delta} bytes in {PROGRESS_WINDOW:?} at early stage"
                        )));
                    }
                    ProgressDecision::AbortStalled => {
                        return Err(DownloadAttemptError::SlowOrTransient(anyhow::anyhow!(
                            "stalled: 0 bytes over {}s",
                            PROGRESS_WINDOW.as_secs() * u64::from(MAX_CONSECUTIVE_ZERO_WINDOWS)
                        )));
                    }
                }
            }
        }
    }

    verify_signature(app_handle, &bytes, &update.signature, &update.version)
        .context("downloaded installer failed signature verification")
        .map_err(DownloadAttemptError::Permanent)?;

    Ok(bytes)
}

impl SilentUpdater {
    fn build_updater_builder(
        app_handle: &tauri::AppHandle,
        verge_lang: Option<&str>,
        proxy_url: Option<&str>,
        endpoints: Option<Vec<tauri::Url>>,
    ) -> Result<tauri_plugin_updater::UpdaterBuilder> {
        let mut updater_builder = app_handle.updater_builder();
        #[cfg(target_os = "windows")]
        {
            let lang_id = nsis_language_id(&clash_verge_i18n::current_language(verge_lang));
            updater_builder = updater_builder.installer_arg(format!("/LANG={lang_id}"));
        }
        #[cfg(not(target_os = "windows"))]
        let _ = verge_lang;
        if let Some(proxy) = proxy_url
            && let Ok(parsed) = tauri::Url::parse(proxy)
        {
            updater_builder = updater_builder.proxy(parsed);
        }
        if let Some(urls) = endpoints
            && !urls.is_empty()
        {
            updater_builder = updater_builder.endpoints(urls)?;
        }
        Ok(updater_builder)
    }

    /// Checks the server: when local Clash proxy is listening, hits GitHub directly via proxy
    /// (avoiding routing through overseas proxy back into domestic mirrors); otherwise tries
    /// domestic mirrors then direct GitHub with explicit timeouts.
    async fn check(app_handle: &tauri::AppHandle) -> Result<Option<Update>> {
        let verge_lang = Config::verge().await.latest_arc().language.clone();
        let github_url = tauri::Url::parse(GITHUB_LATEST_MANIFEST).ok();

        if let Some(proxy) = local_proxy_url().await
            && let Some(gh) = github_url.clone()
            && let Ok(builder) = Self::build_updater_builder(app_handle, verge_lang.as_deref(), Some(&proxy), Some(vec![gh]))
            && let Ok(updater) = builder.build()
        {
            match tokio::time::timeout(Duration::from_secs(10), updater.check()).await {
                Ok(Ok(result)) => return Ok(result),
                Ok(Err(e)) => {
                    logging!(warn, Type::System, "Updater check via local proxy failed, falling back to mirrors: {e}");
                }
                Err(_) => {
                    logging!(warn, Type::System, "Updater check via local proxy timed out, falling back to mirrors");
                }
            }
        }

        let mut direct_endpoints: Vec<tauri::Url> = MIRRORS
            .iter()
            .filter_map(|m| tauri::Url::parse(&format!("{m}{GITHUB_LATEST_MANIFEST}")).ok())
            .collect();
        if let Some(gh) = github_url {
            direct_endpoints.push(gh);
        }
        let updater = Self::build_updater_builder(
            app_handle,
            verge_lang.as_deref(),
            None,
            Some(direct_endpoints),
        )?
        .build()?;
        let result = tokio::time::timeout(Duration::from_secs(15), updater.check())
            .await
            .context("timed out checking for updates")??;
        Ok(result)
    }

    pub async fn check_update_info(&self, app_handle: &tauri::AppHandle) -> Result<Option<AppUpdateInfo>> {
        let update = Self::check(app_handle).await?;
        Ok(update.map(|u| AppUpdateInfo {
            version: u.version,
            body: u.body,
            date: u.date.map(|d| d.to_string()),
        }))
    }

    async fn install(update: Update, bytes: Vec<u8>) -> Result<()> {
        Ok(tokio::task::spawn_blocking(move || update.install(&bytes)).await??)
    }

    /// Installs a newer cached update before normal startup, if the user confirms.
    pub async fn try_install_on_startup(&self, app_handle: &tauri::AppHandle) -> bool {
        if !Config::verge().await.latest_arc().auto_check_update.unwrap_or(true) {
            Self::delete_cache();
            return false;
        }

        let current_version = env!("CARGO_PKG_VERSION");

        let meta = match Self::read_cache_meta() {
            Ok(meta) => meta,
            Err(_) => return false, // No cache, nothing to do
        };

        let cached_version = &meta.version;

        if !is_build_to_stable(current_version, cached_version) && version_lte(cached_version, current_version) {
            logging!(
                info,
                Type::System,
                "Update cache version ({}) <= current ({}), cleaning up",
                cached_version,
                current_version
            );
            Self::delete_cache();
            return false;
        }

        logging!(
            info,
            Type::System,
            "Update cache version ({}) > current ({}), asking user to install",
            cached_version,
            current_version
        );

        // Preserve the cache when skipped so the next launch asks again.
        if !Self::ask_user_to_install(app_handle, cached_version).await {
            logging!(info, Type::System, "User skipped update install, starting normally");
            return false;
        }

        let update = match Self::check(app_handle).await {
            Ok(Some(u)) => u,
            Ok(None) => {
                logging!(
                    info,
                    Type::System,
                    "No update available from server, cache may be stale, cleaning up"
                );
                Self::delete_cache();
                return false;
            }
            Err(e) => {
                logging!(
                    warn,
                    Type::System,
                    "Failed to check for update at startup: {e:#}, will retry next launch"
                );
                return false; // Keep cache for next attempt
            }
        };

        let Some(bytes) = Self::verified_cache(app_handle, &update) else {
            return false;
        };

        let version = update.version.clone();
        logging!(info, Type::System, "Installing cached update v{version} at startup...");

        Self::show_update_splash(app_handle, &version);

        // `install()` may hang (#2558); on Windows NSIS can take over without returning.
        let install = tokio::time::timeout(std::time::Duration::from_secs(30), Self::install(update, bytes));
        match install
            .await
            .unwrap_or_else(|_| Err(anyhow::anyhow!("install timed out (30s)")))
        {
            Ok(()) => {
                logging!(info, Type::System, "Update v{version} install triggered at startup");
                Self::delete_cache();
                true
            }
            Err(e) => {
                logging!(
                    warn,
                    Type::System,
                    "Startup install failed: {e:#}, will retry next launch"
                );
                Self::close_update_splash(app_handle);
                false
            }
        }
    }

    /// Installs `version` for the update dialog, reusing the cache when it holds that version;
    /// `false` when cancelled before the installer starts.
    pub async fn install_update(
        &self,
        app_handle: &tauri::AppHandle,
        version: &str,
        on_event: impl Fn(DownloadEvent) + Sync,
    ) -> Result<bool> {
        let cancel = CancellationToken::new();
        if let Some(prev) = self.manual_cancel.lock().replace(cancel.clone()) {
            prev.cancel();
        }
        let prepared = tokio::select! {
            prepared = Self::prepare_install(app_handle, version, on_event) => Some(prepared),
            () = cancel.cancelled() => None,
        };
        // `cancel_download` cancels under the lock, so once the token is taken back its state is
        // final; a cancel during the last synchronous poll of `prepare_install` still wins.
        self.manual_cancel.lock().take();
        let Some((update, bytes)) = prepared.filter(|_| !cancel.is_cancelled()).transpose()? else {
            logging!(info, Type::System, "Update v{version} cancelled");
            return Ok(false);
        };

        logging!(info, Type::System, "Installing update v{version}...");
        tokio::time::timeout(Duration::from_secs(45), Self::install(update, bytes))
            .await
            .unwrap_or_else(|_| Err(anyhow::anyhow!("install timed out (45s)")))?;
        Self::delete_cache();
        Ok(true)
    }

    async fn prepare_install(
        app_handle: &tauri::AppHandle,
        version: &str,
        on_event: impl Fn(DownloadEvent) + Sync,
    ) -> Result<(Update, Vec<u8>)> {
        let update = Self::check(app_handle)
            .await?
            .filter(|update| update.version == version)
            .with_context(|| format!("v{version} is no longer offered"))?;
        let bytes = match Self::verified_cache(app_handle, &update) {
            Some(bytes) => bytes,
            None => download(app_handle, &update, on_event).await?,
        };
        Ok((update, bytes))
    }

    pub fn cancel_download(&self) {
        let mut slot = self.manual_cancel.lock();
        if let Some(cancel) = slot.take() {
            cancel.cancel();
        }
    }

    /// Drops the downloaded update and aborts a background download in flight.
    pub fn discard_pending(&self) {
        let cancel = self.background_cancel.lock().take();
        if let Some(cancel) = cancel {
            cancel.cancel();
        }
        self.update_ready.store(false, Ordering::Release);
        Self::delete_cache();
    }
}

impl SilentUpdater {
    async fn ask_user_to_install(app_handle: &tauri::AppHandle, version: &str) -> bool {
        use tauri_plugin_dialog::{DialogExt as _, MessageDialogButtons, MessageDialogKind};

        let title = clash_verge_i18n::t!("notifications.updateReady.title");
        let body = clash_verge_i18n::t!("notifications.updateReady.body").replace("{version}", version);
        let install_now = clash_verge_i18n::t!("notifications.updateReady.installNow").into_owned();
        let later = clash_verge_i18n::t!("notifications.updateReady.later").into_owned();

        let (tx, rx) = tokio::sync::oneshot::channel();

        app_handle
            .dialog()
            .message(body)
            .title(title)
            .buttons(MessageDialogButtons::OkCancelCustom(install_now, later))
            .kind(MessageDialogKind::Info)
            .show(move |confirmed| {
                let _ = tx.send(confirmed);
            });

        rx.await.unwrap_or(false)
    }
}

impl SilentUpdater {
    /// Uses injected HTML so the splash has no bundled-file dependency.
    fn show_update_splash(app_handle: &tauri::AppHandle, version: &str) {
        use tauri::{WebviewUrl, WebviewWindowBuilder};

        let window = match WebviewWindowBuilder::new(app_handle, "update-splash", WebviewUrl::App("index.html".into()))
            .title("ZayVerge - Updating")
            .inner_size(300.0, 180.0)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .closable(false)
            .decorations(false)
            .center()
            .always_on_top(true)
            .visible(true)
            .build()
        {
            Ok(w) => w,
            Err(e) => {
                logging!(warn, Type::System, "Failed to create update splash: {e}");
                return;
            }
        };

        let safe_version: String = version
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
            .collect();
        let js = format!(
            r#"
            document.documentElement.innerHTML = `
            <head><meta charset="utf-8"/><style>
              *{{margin:0;padding:0;box-sizing:border-box}}
              html,body{{height:100%;overflow:hidden;user-select:none;-webkit-user-select:none;
                font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}}
              body{{display:flex;flex-direction:column;align-items:center;justify-content:center;
                background:#1e1e2e;color:#cdd6f4}}
              @media(prefers-color-scheme:light){{
                body{{background:#eff1f5;color:#4c4f69}}
                .bar{{background:#dce0e8}}.fill{{background:#1e66f5}}.sub{{color:#6c6f85}}
              }}
              .icon{{width:48px;height:48px;margin-bottom:16px;animation:pulse 2s ease-in-out infinite}}
              .title{{font-size:16px;font-weight:600;margin-bottom:6px}}
              .sub{{font-size:13px;color:#a6adc8;margin-bottom:20px}}
              .bar{{width:200px;height:4px;background:#313244;border-radius:2px;overflow:hidden}}
              .fill{{height:100%;width:30%;background:#89b4fa;border-radius:2px;animation:ind 1.5s ease-in-out infinite}}
              @keyframes ind{{0%{{width:0;margin-left:0}}50%{{width:40%;margin-left:30%}}100%{{width:0;margin-left:100%}}}}
              @keyframes pulse{{0%,100%{{opacity:1}}50%{{opacity:.6}}}}
            </style></head>
            <body>
              <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                <polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
              </svg>
              <div class="title">Installing Update...</div>
              <div class="sub">v{safe_version}</div>
              <div class="bar"><div class="fill"></div></div>
            </body>`;
            "#
        );

        // The new webview may not accept evaluation immediately.
        std::thread::spawn(move || {
            use crate::utils::retry::{RetryError, RetryPolicy, retry_sync};
            let _ = retry_sync(
                RetryPolicy::fixed(std::num::NonZeroUsize::MIN.saturating_add(9), std::time::Duration::ZERO),
                |index| {
                    std::thread::sleep(std::time::Duration::from_millis(100 * (index as u64 + 1)));
                    window.eval(&js).map_err(RetryError::Retry)
                },
            );
        });

        logging!(info, Type::System, "Update splash window shown");
    }

    fn close_update_splash(app_handle: &tauri::AppHandle) {
        use tauri::Manager as _;
        if let Some(window) = app_handle.get_webview_window("update-splash") {
            let _ = window.close();
            logging!(info, Type::System, "Update splash window closed");
        }
    }
}

impl SilentUpdater {
    async fn check_and_download(&self, app_handle: &tauri::AppHandle) -> Result<()> {
        // Registered before reading the switch, so `discard_pending` either cancels it or ran first.
        let cancel = CancellationToken::new();
        *self.background_cancel.lock() = Some(cancel.clone());
        let auto_check = Config::verge().await.latest_arc().auto_check_update.unwrap_or(true);
        if !auto_check {
            logging!(debug, Type::System, "Silent update skipped: auto_check_update is false");
            return Ok(());
        }

        if self.is_update_ready() {
            logging!(debug, Type::System, "Silent update skipped: update already pending");
            return Ok(());
        }

        logging!(info, Type::System, "Silent updater: checking for updates...");

        let update = match Self::check(app_handle).await {
            Ok(Some(update)) => update,
            Ok(None) => {
                logging!(info, Type::System, "Silent updater: no update available");
                return Ok(());
            }
            Err(e) => {
                logging!(warn, Type::System, "Silent updater: check failed: {e}");
                return Err(e);
            }
        };

        let version = update.version.clone();
        logging!(info, Type::System, "Silent updater: update available: v{version}");

        if let Some(body) = &update.body
            && body.to_lowercase().contains("break change")
        {
            logging!(
                info,
                Type::System,
                "Silent updater: breaking change detected in v{version}, notifying frontend"
            );
            super::handle::Handle::notice(
                super::notify::NoticeStatus::Info,
                format!("New version v{version} contains breaking changes. Please update manually."),
            );
            return Ok(());
        }

        if Self::verified_cache(app_handle, &update).is_some() {
            logging!(info, Type::System, "Silent updater: v{version} already cached");
        } else {
            logging!(info, Type::System, "Silent updater: downloading v{version}...");
            let downloaded = tokio::select! {
                bytes = download(app_handle, &update, |_| {}) => Some(bytes),
                () = cancel.cancelled() => None,
            };
            let Some(bytes) = downloaded else {
                logging!(info, Type::System, "Silent updater: download cancelled");
                return Ok(());
            };
            let bytes = bytes?;
            logging!(info, Type::System, "Silent updater: download complete");
            Self::write_cache(&bytes, &version)?;
        }

        // Serialized with `discard_pending` in the verge patch, which holds the same lock.
        let _config_write = Config::lock_config_write().await;
        if cancel.is_cancelled() || !Config::verge().await.latest_arc().auto_check_update.unwrap_or(true) {
            logging!(
                info,
                Type::System,
                "Silent updater: auto check was disabled, discarding v{version}"
            );
            Self::delete_cache();
            return Ok(());
        }

        self.update_ready.store(true, Ordering::Release);

        logging!(
            info,
            Type::System,
            "Silent updater: v{version} ready for startup install on next launch"
        );
        Ok(())
    }

    pub async fn start_background_check(&self, app_handle: tauri::AppHandle) {
        // Permanent watcher: daily update cycles for the lifetime of the app.
        logging!(info, Type::System, "Silent updater: background task started");

        tokio::time::sleep(std::time::Duration::from_secs(10)).await;

        loop {
            if let Err(e) = self.check_and_download(&app_handle).await {
                logging!(warn, Type::System, "Silent updater: cycle error: {e}");
            }

            tokio::time::sleep(std::time::Duration::from_secs(24 * 60 * 60)).await;
        }
    }
}

#[cfg(test)]
mod updater_resilience_tests {
    use super::{ProgressDecision, RANGE_CHUNK_SIZE, SharedChunkState, evaluate_progress_window};

    #[test]
    fn tail_and_mid_download_never_abort_on_slow_speed() {
        let total_len = 60 * 1024 * 1024; // 60 MiB
        let mut zeros = 0;

        // Reproduces the exact user log: 1.13 MB in 10s near the end of download -> must continue!
        assert_eq!(
            evaluate_progress_window(1_131_968, 58 * 1024 * 1024, Some(total_len), true, &mut zeros),
            ProgressDecision::Continue
        );
        // Even 50 KB in 10s when > 15% complete -> must continue!
        assert_eq!(
            evaluate_progress_window(50 * 1024, 20 * 1024 * 1024, Some(total_len), true, &mut zeros),
            ProgressDecision::Continue
        );
        // Early stage (< 15%) with < 30 KB/s and other sources left -> early switch!
        assert_eq!(
            evaluate_progress_window(100 * 1024, 100 * 1024, Some(total_len), true, &mut zeros),
            ProgressDecision::AbortEarlySlow
        );
        // Early stage (< 15%) on the LAST source (allow_early_slow_abort = false) -> keep going!
        assert_eq!(
            evaluate_progress_window(100 * 1024, 100 * 1024, Some(total_len), false, &mut zeros),
            ProgressDecision::Continue
        );
        // Hard stall: 10s of 0 bytes tolerates transient blip; 20s consecutive aborts.
        assert_eq!(
            evaluate_progress_window(0, 30 * 1024 * 1024, Some(total_len), true, &mut zeros),
            ProgressDecision::Continue
        );
        assert_eq!(
            evaluate_progress_window(0, 30 * 1024 * 1024, Some(total_len), true, &mut zeros),
            ProgressDecision::AbortStalled
        );
    }

    #[test]
    fn shared_chunk_state_deduplicates_progress_and_resumes_across_sources() {
        let total_len = RANGE_CHUNK_SIZE + 512;
        let state = SharedChunkState::new(total_len);
        assert_eq!(state.chunk_count, 2);

        // Source 1 completes chunk 0 and partially reads 200 bytes of chunk 1 before failing
        assert_eq!(state.report_chunk_progress(0, RANGE_CHUNK_SIZE), RANGE_CHUNK_SIZE);
        state.store_chunk(0, vec![1u8; RANGE_CHUNK_SIZE]);
        assert_eq!(state.report_chunk_progress(1, 200), 200);
        assert_eq!(state.completed_chunk_count(), 1);
        assert!(state.assemble().is_none());

        // Source 2 skips chunk 0 and re-downloads chunk 1 without double-counting first 200 bytes
        assert!(state.is_chunk_done(0));
        assert!(!state.is_chunk_done(1));
        assert_eq!(state.report_chunk_progress(1, 150), 0);
        assert_eq!(state.report_chunk_progress(1, 512), 312);
        state.store_chunk(1, vec![2u8; 512]);

        assert_eq!(state.total_reported_bytes(), total_len as u64);
        let assembled = state.assemble().unwrap_or_default();
        assert_eq!(assembled.len(), total_len);
        assert_eq!(assembled[0], 1u8);
        assert_eq!(assembled[RANGE_CHUNK_SIZE], 2u8);
    }
}
