//! Ephemeral isolated Mihomo probe runner.
//!
//! Spawns a lightweight, single-node Mihomo instance on an ephemeral localhost port
//! (`mode: rule` with `MATCH,<target_proxy>`, `tun.enable: false`, `auto-detect-interface: true`,
//! real DNS resolution without Fake-IP) so single-node speed tests and per-node AI unlock checks
//! hit the EXACT target node without switching active proxy groups or disturbing live traffic.

use crate::{config::Config, core::handle::Handle, utils::dirs};
use anyhow::{Context as _, Result, anyhow, bail};
use clash_verge_logging::{Type, logging};
use serde_yaml_ng::{Mapping, Value};
use std::{
    collections::{HashMap, HashSet},
    env::current_exe,
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        LazyLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tauri_plugin_mihomo::models::Proxies;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

const MAX_CHAIN_DEPTH: usize = 8;
const PROBE_START_TIMEOUT: Duration = Duration::from_secs(3);
const PROBE_POLL_INTERVAL: Duration = Duration::from_millis(15);

static PROBE_SEQ: AtomicU64 = AtomicU64::new(1);
static PROBE_SEMAPHORE: LazyLock<std::sync::Arc<Semaphore>> =
    LazyLock::new(|| std::sync::Arc::new(Semaphore::new(2)));

const BUILTIN_DIRECT_NAMES: &[&str] = &["DIRECT", "PASS", "COMPATIBLE"];
const BUILTIN_REJECT_NAMES: &[&str] = &["REJECT", "REJECT-DROP"];

pub struct EphemeralProbeCore {
    child: Option<Child>,
    work_dir: PathBuf,
    port: u16,
    resolved_node: String,
    _permit: OwnedSemaphorePermit,
}

impl EphemeralProbeCore {
    pub fn proxy_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub fn resolved_node(&self) -> &str {
        &self.resolved_node
    }

    pub async fn spawn_for_node(target_name: &str) -> Result<Self> {
        let target_trimmed = target_name.trim();
        if target_trimmed.is_empty() {
            bail!("目标节点名称为空");
        }

        let permit = PROBE_SEMAPHORE
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| anyhow!("探测任务信号量不可用"))?;

        // Snapshot live Mihomo proxy groups (best-effort) so group targets and dialer-proxy
        // groups resolve to their active leaf proxy.
        let live_proxies = Handle::mihomo().get_proxies().await.ok();
        let resolved_node = resolve_leaf_name(target_trimmed, live_proxies.as_ref());

        if is_builtin_reject(&resolved_node) {
            bail!("节点「{resolved_node}」为拦截策略，无法测速或检测");
        }

        let runtime_cfg = Config::runtime()
            .await
            .latest_arc()
            .config
            .clone()
            .unwrap_or_default();

        let proxies_list = if is_builtin_direct(&resolved_node) {
            Vec::new()
        } else {
            let app_dir = dirs::app_home_dir().ok();
            let catalog = collect_proxy_catalog(&runtime_cfg, app_dir.as_deref());
            build_proxy_chain(&resolved_node, &catalog, live_proxies.as_ref())?
        };

        let port = reserve_ephemeral_port()?;
        let config_yaml = build_probe_config_yaml(port, &resolved_node, &proxies_list, &runtime_cfg)?;

        let seq = PROBE_SEQ.fetch_add(1, Ordering::Relaxed);
        let work_dir = create_probe_work_dir(seq)?;
        let config_path = work_dir.join("config.yaml");
        std::fs::write(&config_path, config_yaml.as_bytes())
            .with_context(|| format!("写入临时探测配置失败: {}", config_path.display()))?;

        let core_name = Config::verge().await.latest_arc().get_valid_clash_core();
        let core_bin = locate_core_binary(&core_name)?;

        let mut cmd = Command::new(&core_bin);
        cmd.arg("-d")
            .arg(&work_dir)
            .arg("-f")
            .arg(&config_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt as _;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                let _ = std::fs::remove_dir_all(&work_dir);
                return Err(err).with_context(|| format!("启动隔离探测内核失败: {}", core_bin.display()));
            }
        };

        let mut instance = Self {
            child: Some(child),
            work_dir,
            port,
            resolved_node: resolved_node.clone(),
            _permit: permit,
        };

        if let Err(err) = instance.wait_ready().await {
            instance.cleanup_sync();
            return Err(err);
        }

        logging!(
            debug,
            Type::Core,
            "[ProbeCore] started isolated core on 127.0.0.1:{port} for node \"{resolved_node}\""
        );
        Ok(instance)
    }

    async fn wait_ready(&mut self) -> Result<()> {
        let deadline = tokio::time::Instant::now() + PROBE_START_TIMEOUT;
        loop {
            if let Some(child) = self.child.as_mut()
                && let Ok(Some(status)) = child.try_wait()
            {
                bail!("隔离探测内核提前退出 (status={status})，节点配置可能不受当前内核支持");
            }

            if tokio::net::TcpStream::connect(("127.0.0.1", self.port))
                .await
                .is_ok()
            {
                return Ok(());
            }

            if tokio::time::Instant::now() >= deadline {
                bail!("隔离探测内核启动超时");
            }
            tokio::time::sleep(PROBE_POLL_INTERVAL).await;
        }
    }

    fn cleanup_sync(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_dir_all(&self.work_dir);
    }
}

impl Drop for EphemeralProbeCore {
    fn drop(&mut self) {
        self.cleanup_sync();
    }
}

fn is_builtin_direct(name: &str) -> bool {
    BUILTIN_DIRECT_NAMES.iter().any(|b| b.eq_ignore_ascii_case(name))
}

fn is_builtin_reject(name: &str) -> bool {
    BUILTIN_REJECT_NAMES.iter().any(|b| b.eq_ignore_ascii_case(name))
}

fn resolve_leaf_name(start: &str, live_proxies: Option<&Proxies>) -> String {
    let Some(proxies) = live_proxies else {
        return start.to_owned();
    };
    let mut current = start.to_owned();
    let mut visited = HashSet::new();

    for _ in 0..MAX_CHAIN_DEPTH {
        if !visited.insert(current.clone()) {
            break;
        }
        let Some(entry) = proxies.proxies.get(&current) else {
            break;
        };
        let Some(next) = entry.now.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            break;
        };
        if next == current {
            break;
        }
        current = next.to_owned();
    }

    current
}

fn collect_proxy_catalog(runtime_cfg: &Mapping, app_dir: Option<&Path>) -> HashMap<String, Mapping> {
    let mut catalog = HashMap::new();

    if let Some(seq) = runtime_cfg.get("proxies").and_then(Value::as_sequence) {
        insert_proxy_seq(&mut catalog, seq);
    }

    if let Some(providers) = runtime_cfg.get("proxy-providers").and_then(Value::as_mapping) {
        for (_, provider_val) in providers {
            let Some(provider_map) = provider_val.as_mapping() else {
                continue;
            };
            let Some(path_str) = provider_map.get("path").and_then(Value::as_str) else {
                continue;
            };
            let candidate = Path::new(path_str);
            let resolved_path = if candidate.is_absolute() {
                candidate.to_path_buf()
            } else if let Some(base) = app_dir {
                base.join(candidate)
            } else {
                continue;
            };
            let Ok(content) = std::fs::read_to_string(&resolved_path) else {
                continue;
            };
            if let Ok(doc) = serde_yaml_ng::from_str::<Value>(&content) {
                if let Some(seq) = doc.get("proxies").and_then(Value::as_sequence) {
                    insert_proxy_seq(&mut catalog, seq);
                } else if let Some(seq) = doc.as_sequence() {
                    insert_proxy_seq(&mut catalog, seq);
                }
            }
        }
    }

    catalog
}

fn insert_proxy_seq(catalog: &mut HashMap<String, Mapping>, seq: &[Value]) {
    for item in seq {
        let Some(map) = item.as_mapping() else {
            continue;
        };
        let Some(name) = map.get("name").and_then(Value::as_str) else {
            continue;
        };
        catalog.entry(name.to_owned()).or_insert_with(|| map.clone());
    }
}

fn build_proxy_chain(
    leaf_name: &str,
    catalog: &HashMap<String, Mapping>,
    live_proxies: Option<&Proxies>,
) -> Result<Vec<Mapping>> {
    let mut result = Vec::new();
    let mut visited = HashSet::new();
    let mut current_name = leaf_name.to_owned();

    for _ in 0..MAX_CHAIN_DEPTH {
        if !visited.insert(current_name.clone()) {
            bail!("节点「{leaf_name}」存在循环 dialer-proxy 依赖，无法隔离探测");
        }
        let Some(orig) = catalog.get(&current_name) else {
            bail!(
                "未在当前运行时配置中找到节点「{current_name}」的完整定义（若为加密远程集合，请切换至标准 YAML 订阅）"
            );
        };
        let mut cloned = orig.clone();
        let next_hop = cloned
            .get("dialer-proxy")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|raw| resolve_leaf_name(raw, live_proxies));

        if let Some(ref resolved_hop) = next_hop {
            if is_builtin_direct(resolved_hop) {
                cloned.remove("dialer-proxy");
                result.push(cloned);
                break;
            }
            if is_builtin_reject(resolved_hop) {
                bail!("前置代理「{resolved_hop}」为拦截策略，无法建立连接");
            }
            cloned.insert(Value::from("dialer-proxy"), Value::from(resolved_hop.as_str()));
            result.push(cloned);
            current_name = resolved_hop.clone();
        } else {
            result.push(cloned);
            break;
        }
    }

    Ok(result)
}

fn build_probe_config_yaml(
    port: u16,
    target_policy: &str,
    proxies_list: &[Mapping],
    runtime_cfg: &Mapping,
) -> Result<String> {
    let mut root = Mapping::new();
    root.insert(Value::from("bind-address"), Value::from("127.0.0.1"));
    root.insert(Value::from("mixed-port"), Value::from(port));
    root.insert(Value::from("allow-lan"), Value::from(false));
    root.insert(Value::from("mode"), Value::from("rule"));
    root.insert(Value::from("log-level"), Value::from("silent"));
    root.insert(Value::from("ipv6"), Value::from(true));

    // Preserve explicit interface binding if configured; otherwise enable auto-detect-interface
    // so outbound probe sockets bind to the physical NIC and bypass main Mihomo's TUN.
    if let Some(iface) = runtime_cfg
        .get("interface-name")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        root.insert(Value::from("interface-name"), Value::from(iface));
    } else {
        root.insert(Value::from("auto-detect-interface"), Value::from(true));
    }

    // Use real DNS resolution (no Fake-IP) directly out the physical NIC so domain-based
    // proxy servers resolve to real IPs even when the main core runs TUN + Fake-IP.
    let mut dns = Mapping::new();
    dns.insert(Value::from("enable"), Value::from(true));
    dns.insert(Value::from("ipv6"), Value::from(true));
    let nameservers = extract_probe_nameservers(runtime_cfg);
    dns.insert(Value::from("default-nameserver"), Value::Sequence(nameservers.clone()));
    dns.insert(Value::from("nameserver"), Value::Sequence(nameservers));
    root.insert(Value::from("dns"), Value::Mapping(dns));

    let mut tun = Mapping::new();
    tun.insert(Value::from("enable"), Value::from(false));
    root.insert(Value::from("tun"), Value::Mapping(tun));

    if !proxies_list.is_empty() {
        root.insert(
            Value::from("proxies"),
            Value::Sequence(proxies_list.iter().cloned().map(Value::Mapping).collect()),
        );
    }

    let match_rule = format!("MATCH,{target_policy}");
    root.insert(Value::from("rules"), Value::Sequence(vec![Value::from(match_rule)]));

    serde_yaml_ng::to_string(&root).context("序列化临时探测配置失败")
}

fn extract_probe_nameservers(runtime_cfg: &Mapping) -> Vec<Value> {
    let mut servers = Vec::new();
    if let Some(dns_map) = runtime_cfg.get("dns").and_then(Value::as_mapping) {
        for key in ["default-nameserver", "proxy-server-nameserver"] {
            if let Some(seq) = dns_map.get(key).and_then(Value::as_sequence) {
                for entry in seq {
                    if let Some(s) = entry.as_str().map(str::trim)
                        && !s.is_empty()
                        && !s.eq_ignore_ascii_case("system")
                        && !servers.iter().any(|v: &Value| v.as_str() == Some(s))
                    {
                        servers.push(Value::from(s));
                    }
                }
            }
        }
    }
    if servers.is_empty() {
        servers = vec![
            Value::from("223.5.5.5"),
            Value::from("119.29.29.29"),
            Value::from("1.1.1.1"),
            Value::from("8.8.8.8"),
        ];
    }
    servers
}

fn reserve_ephemeral_port() -> Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0").context("无法分配临时本地端口")?;
    let port = listener.local_addr().context("无法读取临时端口")?.port();
    drop(listener);
    Ok(port)
}

fn create_probe_work_dir(seq: u64) -> Result<PathBuf> {
    let base = dirs::app_home_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("probe_tmp");
    let dir = base.join(format!("p_{}_{seq}", std::process::id()));
    std::fs::create_dir_all(&dir).with_context(|| format!("无法创建临时目录: {}", dir.display()))?;
    Ok(dir)
}

fn locate_core_binary(core_name: &str) -> Result<PathBuf> {
    let ext = if cfg!(windows) { ".exe" } else { "" };
    if let Ok(exe) = current_exe() {
        let sibling = exe.with_file_name(format!("{core_name}{ext}"));
        if sibling.is_file() {
            return Ok(sibling);
        }
        // Fallback: sidecar directory during dev/test builds
        if let Some(parent) = exe.parent() {
            let candidates = [
                parent.join(format!("{core_name}-x86_64-pc-windows-msvc{ext}")),
                parent.join("sidecar").join(format!("{core_name}{ext}")),
                parent
                    .join("sidecar")
                    .join(format!("{core_name}-x86_64-pc-windows-msvc{ext}")),
            ];
            for candidate in candidates {
                if candidate.is_file() {
                    return Ok(candidate);
                }
            }
        }
    }
    bail!("未找到内核可执行文件 ({core_name}{ext})")
}

#[cfg(test)]
mod tests {
    use super::{build_probe_config_yaml, build_proxy_chain, collect_proxy_catalog};
    use serde_yaml_ng::{Mapping, Value};

    #[test]
    fn builds_chained_proxy_and_rejects_cycles() {
        let yaml = r#"
proxies:
  - name: landing
    type: vless
    server: 1.2.3.4
    port: 443
    dialer-proxy: relay
  - name: relay
    type: ss
    server: 5.6.7.8
    port: 8388
  - name: loop-a
    type: http
    server: 1.1.1.1
    port: 80
    dialer-proxy: loop-b
  - name: loop-b
    type: http
    server: 2.2.2.2
    port: 80
    dialer-proxy: loop-a
"#;
        let runtime_cfg: Mapping = serde_yaml_ng::from_str(yaml).unwrap_or_default();
        let catalog = collect_proxy_catalog(&runtime_cfg, None);

        let chain = build_proxy_chain("landing", &catalog, None).unwrap_or_default();
        assert_eq!(chain.len(), 2);
        assert_eq!(chain[0].get("name").and_then(Value::as_str), Some("landing"));
        assert_eq!(chain[1].get("name").and_then(Value::as_str), Some("relay"));

        assert!(build_proxy_chain("loop-a", &catalog, None).is_err());

        let config_str = build_probe_config_yaml(45678, "landing", &chain, &runtime_cfg).unwrap_or_default();
        let parsed: Mapping = serde_yaml_ng::from_str(&config_str).unwrap_or_default();
        assert_eq!(parsed.get("mixed-port").and_then(Value::as_u64), Some(45678));
        assert_eq!(parsed.get("auto-detect-interface").and_then(Value::as_bool), Some(true));
        let rules = parsed
            .get("rules")
            .and_then(Value::as_sequence)
            .cloned()
            .unwrap_or_default();
        assert_eq!(rules.first().and_then(Value::as_str), Some("MATCH,landing"));
    }
}
