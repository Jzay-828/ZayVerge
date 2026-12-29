mod wininet;

use super::Sysopt;
use crate::{
    config::Config,
    core::{
        notification::{self, FailedOperation},
        proxy_control::{SysproxyFailure, SystemProxyStateUnknown},
    },
};
use anyhow::{Result, ensure};
use clash_verge_logging::{Type, logging};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::Duration,
};
use sysproxy::{Autoproxy, GuardType, Sysproxy};
use tokio::task::{JoinHandle, spawn_blocking};
use windows::{
    Win32::Networking::WinInet::{
        PROXY_TYPE_AUTO_DETECT, PROXY_TYPE_AUTO_PROXY_URL, PROXY_TYPE_DIRECT, PROXY_TYPE_PROXY,
    },
    core::{Error, HSTRING},
};

// None is LAN. Each VPN or dial-up connection can have different settings.
type Connection = Option<HSTRING>;
type Changes = BTreeMap<Connection, Change>;

#[derive(Clone, Default, PartialEq, Eq)]
struct Settings {
    flags: u32,
    server: HSTRING,
    bypass: HSTRING,
    pac: HSTRING,
}

impl Settings {
    fn target(sys: &Sysproxy, auto: &Autoproxy) -> Result<Self> {
        if auto.enable {
            return Ok(Self {
                flags: PROXY_TYPE_DIRECT | PROXY_TYPE_AUTO_PROXY_URL | PROXY_TYPE_AUTO_DETECT,
                pac: auto.url.as_str().into(),
                ..Self::default()
            });
        }
        ensure!(
            !sys.host.contains('\0') && !sys.bypass.contains('\0'),
            "invalid system proxy setting"
        );
        Ok(Self {
            flags: PROXY_TYPE_DIRECT | PROXY_TYPE_PROXY,
            server: format!("{}:{}", sys.host, sys.port).into(),
            bypass: sys.bypass.as_str().into(),
            ..Self::default()
        })
    }

    fn auto_proxy(&self) -> Autoproxy {
        Autoproxy {
            enable: self.flags & PROXY_TYPE_AUTO_PROXY_URL != 0 && !self.pac.is_empty(),
            url: self.pac.to_string_lossy(),
        }
    }

    fn matches_active(&self, other: &Self) -> bool {
        self.flags == other.flags
            && (self.flags & PROXY_TYPE_PROXY == 0 || (self.server == other.server && self.bypass == other.bypass))
            && (self.flags & PROXY_TYPE_AUTO_PROXY_URL == 0 || self.pac == other.pac)
    }
}

struct Change {
    original: Settings,
    applied: Settings,
}

impl Change {
    fn new(original: Settings, target: &Settings) -> Self {
        let mut applied = target.clone();
        if target.flags & PROXY_TYPE_PROXY != 0 {
            applied.pac.clone_from(&original.pac);
        } else {
            applied.server.clone_from(&original.server);
            applied.bypass.clone_from(&original.bypass);
        }
        Self { original, applied }
    }

    fn original_if_owned(&self, current: &Settings) -> Option<Settings> {
        if !current.matches_active(&self.applied) {
            return None;
        }
        // WinINet retains inactive fields. Preserve edits to them without treating them as enabled.
        let mut original = self.original.clone();
        if current.server != self.applied.server {
            original.server.clone_from(&current.server);
        }
        if current.bypass != self.applied.bypass {
            original.bypass.clone_from(&current.bypass);
        }
        if current.pac != self.applied.pac {
            original.pac.clone_from(&current.pac);
        }
        Some(original)
    }
}

#[derive(Default)]
pub(super) struct Session {
    owned: Changes,
    displaced: BTreeSet<Connection>,
    notify_pending: bool,
    guard_target: Option<Settings>,
    guard: Option<JoinHandle<()>>,
}

fn notify(pending: &mut bool) -> Result<(), Error> {
    if *pending {
        wininet::notify()?;
        *pending = false;
    }
    Ok(())
}

fn restore(owned: &mut Changes, displaced: &mut BTreeSet<Connection>, pending: &mut bool) -> Result<(), Error> {
    let mut result = Ok(());
    owned.retain(|name, change| {
        let restored = wininet::read(name).and_then(|current| {
            let Some(original) = change.original_if_owned(&current) else {
                displaced.insert(name.clone());
                return Ok(());
            };
            if original != current {
                *pending = true;
                wininet::write(name, &current, &original)?;
            }
            Ok(())
        });
        if let Err(error) = restored {
            if result.is_ok() {
                result = Err(error);
            }
            return true;
        }
        false
    });
    let notified = notify(pending);
    result.and(notified)
}

fn system_call(error: Error) -> anyhow::Error {
    anyhow::Error::new(sysproxy::Error::SystemCall(error)).context(SysproxyFailure::SystemCallFailed)
}

impl Session {
    fn apply(&mut self, target: &Settings, takeover: bool) -> Result<()> {
        let names = wininet::connections().map_err(system_call)?;
        let mut next = Changes::new();
        let mut undo = Changes::new();
        for name in names {
            if !takeover && self.displaced.contains(&name) {
                continue;
            }
            let current = wininet::read(&name).map_err(system_call)?;
            let original = match self.owned.get(&name) {
                Some(previous) => previous.original_if_owned(&current),
                None => Some(current.clone()),
            };
            if original.is_none() && !takeover {
                self.displaced.insert(name);
                continue;
            }
            let mut change = Change::new(original.unwrap_or_else(|| current.clone()), target);
            if current.matches_active(target) {
                change.applied = current;
            } else {
                undo.insert(
                    name.clone(),
                    Change {
                        original: current,
                        applied: change.applied.clone(),
                    },
                );
            }
            next.insert(name, change);
        }

        // Roll back only attempted writes, to the immediately preceding mode, not the initial snapshot.
        let mut attempted = Changes::new();
        let result = undo
            .into_iter()
            .try_for_each(|(name, change)| {
                self.notify_pending = true;
                let attempt = attempted.entry(name.clone()).or_insert(change);
                let stored = wininet::write(&name, &attempt.original, &attempt.applied)?;
                attempt.applied.clone_from(&stored);
                if let Some(change) = next.get_mut(&name) {
                    change.applied = stored;
                }
                Ok(())
            })
            .and_then(|()| notify(&mut self.notify_pending));
        if let Err(error) = result {
            let cause = system_call(error);
            if let Err(rollback) = restore(&mut attempted, &mut BTreeSet::new(), &mut self.notify_pending) {
                for name in attempted.keys() {
                    if let Some(change) = next.remove(name) {
                        self.owned.insert(name.clone(), change);
                    }
                }
                self.stop_guard();
                self.guard_target = None;
                return Err(cause
                    .context(format!("restoring the previous proxy failed: {rollback}"))
                    .context(SystemProxyStateUnknown));
            }
            return Err(cause);
        }
        self.owned = next;
        if takeover {
            self.displaced.clear();
        }
        Ok(())
    }

    fn stop_guard(&mut self) {
        if let Some(guard) = self.guard.take() {
            guard.abort();
        }
    }
}

impl Sysopt {
    pub(crate) async fn auto_proxy(&self) -> Result<Autoproxy> {
        let session = Arc::clone(&self.session).lock_owned().await;
        spawn_blocking(move || {
            let _session = session;
            wininet::read(&None)
                .map(|settings| settings.auto_proxy())
                .map_err(system_call)
        })
        .await?
    }

    pub(super) async fn apply_sysproxy(&self, sys: Sysproxy, auto: Autoproxy, guard: GuardType) -> Result<()> {
        let target = Settings::target(&sys, &auto)?;
        let guarded = !matches!(guard, GuardType::None);
        let takeover = guarded || notification::what_was_asked() == FailedOperation::SystemProxyEnable;
        let mut session = Arc::clone(&self.session).lock_owned().await;
        spawn_blocking(move || {
            session.apply(&target, takeover)?;
            session.stop_guard();
            session.guard_target = guarded.then_some(target);
            Ok(())
        })
        .await?
    }

    pub(super) async fn restore_proxy(&self, restarting: bool) -> Result<()> {
        let mut session = Arc::clone(&self.session).lock_owned().await;
        spawn_blocking(move || {
            session.stop_guard();
            session.guard_target = None;
            let Session {
                owned,
                displaced,
                notify_pending,
                ..
            } = &mut *session;
            restore(owned, displaced, notify_pending).map_err(system_call)?;
            // A background Core restart must not reclaim a proxy that another client took over.
            if !restarting {
                displaced.clear();
            }
            Ok(())
        })
        .await?
    }

    pub(in crate::core) async fn reset_sysproxy(&self) -> Result<()> {
        let _update = self.update_lock.lock().await;
        self.restore_proxy(true).await
    }

    pub(in crate::core) async fn stop_proxy_guard(&self) -> bool {
        self.session.lock().await.stop_guard();
        true
    }

    pub(in crate::core) async fn refresh_guard(&self) -> bool {
        let verge = Config::verge().await.latest_arc();
        let mut session = self.session.lock().await;
        session.stop_guard();
        if !verge.enable_system_proxy.unwrap_or_default() || !verge.enable_proxy_guard.unwrap_or_default() {
            return true;
        }
        if session.guard_target.is_none() {
            return false;
        }
        let interval = Duration::from_secs(verge.proxy_guard_duration.unwrap_or(30).max(1));
        let shared = Arc::clone(&self.session);
        session.guard = Some(tokio::spawn(async move {
            let id = tokio::task::id();
            loop {
                tokio::time::sleep(interval).await;
                // Hold the session through the blocking write so a stopped guard cannot write after restore.
                let mut session = Arc::clone(&shared).lock_owned().await;
                let result = spawn_blocking(move || {
                    if session.guard.as_ref().map(JoinHandle::id) != Some(id) {
                        return None;
                    }
                    let target = session.guard_target.clone()?;
                    Some(session.apply(&target, true))
                })
                .await;
                match result {
                    Ok(Some(Ok(()))) => {}
                    Ok(Some(Err(error))) => logging!(warn, Type::Core, "system proxy guard failed: {error:#}"),
                    _ => break,
                }
            }
        }));
        true
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Change, PROXY_TYPE_AUTO_DETECT, PROXY_TYPE_AUTO_PROXY_URL, PROXY_TYPE_DIRECT, PROXY_TYPE_PROXY, Settings,
    };

    #[test]
    fn switching_modes_preserves_the_original_connection() -> anyhow::Result<()> {
        let original = Settings {
            flags: PROXY_TYPE_DIRECT | PROXY_TYPE_PROXY | PROXY_TYPE_AUTO_PROXY_URL | PROXY_TYPE_AUTO_DETECT,
            server: "http=office:80;https=[::1]:443;socks=socks:1080".into(),
            bypass: "intranet;*.corp;<local>".into(),
            pac: "https://office/config.pac".into(),
        };
        let manual = Settings {
            flags: PROXY_TYPE_DIRECT | PROXY_TYPE_PROXY,
            server: "127.0.0.1:7890".into(),
            ..Settings::default()
        };
        let pac = Settings {
            flags: PROXY_TYPE_DIRECT | PROXY_TYPE_AUTO_PROXY_URL,
            pac: "http://127.0.0.1:9097/commands/pac".into(),
            ..Settings::default()
        };
        let mut before = original.clone();
        for target in [&manual, &pac, &manual, &pac] {
            let change = Change::new(before, target);
            assert_eq!(change.applied.auto_proxy().enable, target == &pac);
            before = change
                .original_if_owned(&change.applied)
                .ok_or_else(|| anyhow::anyhow!("lost ownership"))?;
            assert!(before == original);
        }
        Ok(())
    }

    #[test]
    fn a_retained_pac_url_is_not_proof_of_ownership() {
        let pac = Settings {
            flags: PROXY_TYPE_DIRECT | PROXY_TYPE_AUTO_PROXY_URL,
            pac: "http://127.0.0.1:9097/commands/pac".into(),
            ..Settings::default()
        };
        let change = Change::new(Settings::default(), &pac);
        let mut current = pac;
        current.server = "http=office:80;https=office:443".into();
        assert!(
            change
                .original_if_owned(&current)
                .is_some_and(|saved| saved.server == current.server)
        );
        current.flags = PROXY_TYPE_DIRECT | PROXY_TYPE_PROXY;
        assert!(!current.auto_proxy().enable);
        assert!(change.original_if_owned(&current).is_none());
    }
}
