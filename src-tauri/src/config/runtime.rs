use anyhow::{Context as _, Result, ensure};
use serde_yaml_ng::{Mapping, Value};
use smartstring::alias::String;
use std::collections::{HashMap, HashSet};

use crate::enhance::field::use_keys;

const PATCH_CONFIG_INNER: [&str; 5] = ["allow-lan", "ipv6", "log-level", "unified-delay", "tunnels"];

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)]
pub struct AppliedProxyChain {
    pub group: std::string::String,
    pub nodes: Vec<std::string::String>,
    /// None restores automatic selection for an unpinned URLTest group.
    pub previous: Option<std::string::String>,
}

#[derive(Clone)]
pub(crate) struct ProxyChainOverride {
    pub applied: AppliedProxyChain,
    original_dialers: Vec<Option<Value>>,
}

#[derive(Default, Clone)]
pub struct IRuntime {
    pub config: Option<Mapping>,
    pub(crate) dns_override: Option<super::dns::DnsOverrideState>,
    pub(crate) proxy_chain: Option<ProxyChainOverride>,
    // Keys seen in the profile pipeline, including merge and script output.
    pub exists_keys: HashSet<String>,
    // TODO 或许可以用 FixMap 来存储以提升效率
    pub chain_logs: HashMap<String, Vec<(String, String)>>,
}

impl IRuntime {
    #[inline]
    pub fn patch_config(&mut self, patch: &Mapping) {
        let config = if let Some(config) = self.config.as_mut() {
            config
        } else {
            return;
        };

        for key in PATCH_CONFIG_INNER.iter() {
            if let Some(value) = patch.get(key) {
                config.insert((*key).into(), value.clone());
            }
        }

        let Some(patch_tun) = patch.get("tun") else {
            return;
        };

        let tun_key = Value::from("tun");
        if !matches!(config.get(&tun_key), Some(Value::Mapping(_))) {
            config.insert(tun_key.clone(), Value::Mapping(Mapping::new()));
        }

        if let (Some(patch_tun_mapping), Some(Value::Mapping(tun))) = (patch_tun.as_mapping(), config.get_mut(&tun_key))
        {
            for key in use_keys(patch_tun_mapping) {
                if let Some(value) = patch_tun_mapping.get(key.as_str()) {
                    tun.insert(Value::from(key.as_str()), value.clone());
                }
            }
        }
    }

    pub fn update_proxy_chain_config(&mut self, next: Option<AppliedProxyChain>) -> Result<bool> {
        if self.proxy_chain.as_ref().map(|chain| &chain.applied) == next.as_ref() {
            return Ok(false);
        }

        let proxies = self
            .config
            .as_mut()
            .and_then(|config| config.get_mut("proxies"))
            .and_then(Value::as_sequence_mut)
            .context("No runtime proxies available for chaining")?;
        if let Some(previous) = self.proxy_chain.take() {
            for (name, original) in previous.applied.nodes.iter().zip(previous.original_dialers) {
                let proxy = chain_node(proxies, name)?;
                if let Some(value) = original {
                    proxy.insert("dialer-proxy".into(), value);
                } else {
                    proxy.remove("dialer-proxy");
                }
            }
        }

        if let Some(applied) = next {
            ensure!(!applied.group.is_empty() && applied.nodes.len() >= 2, "Invalid proxy chain");
            let mut seen = HashSet::new();
            let mut original_dialers = Vec::with_capacity(applied.nodes.len());
            let mut upstream: Option<&str> = None;
            for name in &applied.nodes {
                ensure!(seen.insert(name), "Duplicate proxy chain node: {name}");
                let proxy = chain_node(proxies, name)?;
                // The entry must not silently inherit a subscription's upstream hop.
                original_dialers.push(match upstream {
                    Some(node) => proxy.insert("dialer-proxy".into(), node.into()),
                    None => proxy.remove("dialer-proxy"),
                });
                upstream = Some(name);
            }
            self.proxy_chain = Some(ProxyChainOverride {
                applied,
                original_dialers,
            });
        }
        Ok(true)
    }
}

fn chain_node<'a>(proxies: &'a mut [Value], name: &str) -> Result<&'a mut Mapping> {
    proxies
        .iter_mut()
        .filter_map(Value::as_mapping_mut)
        .find(|proxy| proxy.get("name").and_then(Value::as_str) == Some(name))
        .with_context(|| format!("Proxy chain node is not in the runtime proxies list: {name}"))
}

#[cfg(test)]
mod tests {
    use super::{AppliedProxyChain, IRuntime};
    use anyhow::Context as _;

    #[test]
    fn chain_edits_restore_only_their_own_dialers() -> anyhow::Result<()> {
        let original = serde_yaml_ng::from_str(
            "proxies: [{name: A, dialer-proxy: C}, {name: B}, {name: C}, {name: D, dialer-proxy: C}]",
        )?;
        let mut runtime = IRuntime {
            config: Some(original),
            ..IRuntime::default()
        };
        let before = runtime.config.clone();
        assert!(!runtime.update_proxy_chain_config(None)?);
        let chain = |first: &str| AppliedProxyChain {
            group: "group".into(),
            nodes: vec![first.into(), "B".into()],
            previous: Some("C".into()),
        };
        runtime.update_proxy_chain_config(Some(chain("A")))?;
        let proxies = runtime
            .config
            .as_ref()
            .and_then(|config| config.get("proxies"))
            .context("missing proxies")?;
        assert!(proxies[0].get("dialer-proxy").is_none());
        assert_eq!(proxies[1]["dialer-proxy"], "A");
        assert_eq!(proxies[3]["dialer-proxy"], "C");
        runtime.update_proxy_chain_config(Some(chain("C")))?;
        runtime.update_proxy_chain_config(None)?;
        assert_eq!(runtime.config, before);
        Ok(())
    }
}
