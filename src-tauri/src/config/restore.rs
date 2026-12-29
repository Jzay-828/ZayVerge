use super::{IClashTemp, IProfiles, IVerge};
use crate::{
    constants::files::DNS_CONFIG,
    enhance::seq::SeqMap,
    process::AsyncHandler,
    utils::{dirs, help},
};
use anyhow::{Context as _, Result, bail, ensure};
use serde_yaml_ng::Mapping;
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

const PROFILES: &str = "profiles";

pub(crate) struct StagedBackup {
    root: PathBuf,
    keep: bool,
}

pub(crate) struct RestoredConfig {
    pub clash: IClashTemp,
    pub verge: IVerge,
    pub profiles: IProfiles,
    pub dns: Mapping,
}

impl StagedBackup {
    pub fn new(home: &Path) -> Result<Self> {
        // Same volume as every destination so replacing a file or the profiles directory is a rename.
        let root = home.join(format!(".restore-{}", nanoid::nanoid!()));
        fs::create_dir(&root)?;
        Ok(Self { root, keep: false })
    }

    pub fn download_path(&self) -> PathBuf {
        self.root.join("download.zip")
    }

    pub fn profile_dir(&self) -> PathBuf {
        self.root.join(PROFILES)
    }

    pub fn extract(&self, source: &Path) -> Result<()> {
        let mut archive = zip::ZipArchive::new(fs::File::open(source)?)?;
        fs::create_dir(self.profile_dir())?;
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index)?;
            let name = entry.name()?.replace('\\', "/");
            ensure!(!entry.is_symlink(), "Unexpected link in backup");
            if name == "profiles/" && entry.is_dir() {
                continue;
            }
            ensure!(entry.is_file(), "Unexpected directory in backup");
            let destination = if let Some(file) = name.strip_prefix("profiles/") {
                IProfiles::validate_profile_file(file)?;
                ensure!(!file.contains(':'), "Invalid profile filename");
                self.profile_dir().join(file)
            } else {
                ensure!(
                    [dirs::VERGE_CONFIG, dirs::CLASH_CONFIG, dirs::PROFILE_YAML, DNS_CONFIG].contains(&name.as_str()),
                    "Unexpected file in backup: {name}"
                );
                self.root.join(name)
            };
            let mut output = fs::File::create_new(&destination)?;
            std::io::copy(&mut entry, &mut output)?;
        }
        Ok(())
    }

    pub async fn read_config(&self) -> Result<RestoredConfig> {
        let mut verge = help::read_yaml::<IVerge>(&self.root.join(dirs::VERGE_CONFIG)).await?;
        verge.restore_pac_template();
        ensure!(
            IVerge::VALID_CLASH_CORES.contains(&verge.get_valid_clash_core().as_str()),
            "Unsupported core in backup"
        );
        let clash = help::read_mapping(&self.root.join(dirs::CLASH_CONFIG)).await?;
        let profiles = help::read_yaml::<IProfiles>(&self.root.join(dirs::PROFILE_YAML)).await?;
        let directory = self.profile_dir();
        let profiles = AsyncHandler::spawn_blocking(move || -> Result<_> {
            validate_profiles(&profiles, &directory)?;
            Ok(profiles)
        })
        .await??;
        let dns_path = self.root.join(DNS_CONFIG);
        let dns = if dns_path.try_exists()? {
            help::read_mapping(&dns_path).await?
        } else {
            ensure!(
                !verge
                    .dns_settings_for(profiles.current.as_deref().unwrap_or_default())
                    .enabled,
                "The backup is missing the active DNS override"
            );
            Mapping::new()
        };
        Ok(RestoredConfig {
            clash: IClashTemp::from_mapping(clash),
            verge,
            profiles,
            dns,
        })
    }

    pub async fn preserve_webdav(&self, restored: &mut IVerge, current: &IVerge) -> Result<()> {
        restored.webdav_url.clone_from(&current.webdav_url);
        restored.webdav_username.clone_from(&current.webdav_username);
        restored.webdav_password.clone_from(&current.webdav_password);
        help::save_yaml(&self.root.join(dirs::VERGE_CONFIG), restored, Some("# ZayVerge Config")).await
    }

    pub fn install(&mut self, home: &Path) -> Result<()> {
        let previous = self.root.join("previous");
        fs::create_dir(&previous)?;
        let mut moves = Vec::new();
        let mut replace = |name: &str| -> Result<()> {
            let live = home.join(name);
            let staged = self.root.join(name);
            if live.try_exists()? {
                let kind = live.symlink_metadata()?.file_type();
                if name == PROFILES {
                    ensure!(kind.is_dir(), "Unexpected file type for profiles");
                    // The backup writer only includes direct files. Never remove an unarchived subtree.
                    for entry in fs::read_dir(&live)? {
                        ensure!(
                            entry?.file_type()?.is_file(),
                            "Unexpected directory or link in profiles"
                        );
                    }
                } else {
                    ensure!(kind.is_file(), "Unexpected file type for {name}");
                }
                let old = previous.join(name);
                fs::rename(&live, &old)?;
                moves.push((live.clone(), old));
            }
            // An absent optional DNS override must not inherit the previous installation's file.
            if name != DNS_CONFIG || staged.try_exists()? {
                fs::rename(&staged, &live)?;
                moves.push((staged, live));
            }
            Ok(())
        };

        for name in [
            PROFILES,
            dirs::CLASH_CONFIG,
            dirs::PROFILE_YAML,
            DNS_CONFIG,
            dirs::VERGE_CONFIG,
        ] {
            if let Err(error) = replace(name) {
                let mut failures = Vec::new();
                for (from, to) in moves.into_iter().rev() {
                    if let Err(rollback) = fs::rename(&to, &from) {
                        failures.push(format!("{}: {rollback}", from.display()));
                    }
                }
                if !failures.is_empty() {
                    self.keep = true;
                    return Err(error.context(format!(
                        "Rollback incomplete. Recovery files retained in {} ({})",
                        previous.display(),
                        failures.join(", ")
                    )));
                }
                return Err(error).with_context(|| format!("Failed to restore {name}"));
            }
        }
        Ok(())
    }
}

impl Drop for StagedBackup {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}

fn validate_profiles(profiles: &IProfiles, directory: &Path) -> Result<()> {
    let items = profiles.items.as_deref().context("Missing profile list in backup")?;
    let mut ids = HashSet::new();
    for item in items {
        let uid = item.uid.as_deref().context("Missing profile ID in backup")?;
        IProfiles::validate_profile_file(uid)?;
        ensure!(!uid.contains(':') && ids.insert(uid), "Invalid or duplicate profile ID");
        let file = item.file.as_deref().context("Missing profile filename")?;
        IProfiles::validate_profile_file(file)?;
        ensure!(!file.contains(':'), "Invalid profile filename");
        let content =
            fs::read_to_string(directory.join(file)).with_context(|| format!("Missing or unreadable profile {uid}"))?;
        match item.itype.as_deref() {
            Some("local" | "remote") => {
                serde_yaml_ng::from_str::<Mapping>(&content)?;
            }
            Some("merge") => {
                // A new profile has a comment-only merge template.
                serde_yaml_ng::from_str::<Option<Mapping>>(&content)?;
            }
            Some("rules" | "proxies" | "groups") => {
                serde_yaml_ng::from_str::<SeqMap>(&content)?;
            }
            Some("script") => {
                boa_engine::Script::parse(
                    boa_engine::Source::from_bytes(&content),
                    None,
                    &mut boa_engine::Context::default(),
                )
                .map_err(|err| anyhow::anyhow!("Invalid profile script {uid}: {err}"))?;
            }
            _ => bail!("Unknown profile type for {uid}"),
        }
        if let Some(options) = &item.option {
            for (kind, reference) in [
                ("merge", &options.merge),
                ("script", &options.script),
                ("rules", &options.rules),
                ("proxies", &options.proxies),
                ("groups", &options.groups),
            ] {
                if let Some(id) = reference {
                    ensure!(
                        profiles.get_item(id)?.itype.as_deref() == Some(kind),
                        "Invalid {kind} reference for {uid}"
                    );
                }
            }
        }
    }
    if let Some(uid) = &profiles.current {
        ensure!(
            matches!(profiles.get_item(uid)?.itype.as_deref(), Some("local" | "remote")),
            "Invalid active profile"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use zip::write::SimpleFileOptions;

    #[tokio::test]
    async fn staged_backup_requires_valid_profiles_and_keeps_local_webdav_settings() -> Result<()> {
        let stage = StagedBackup::new(&std::env::temp_dir())?;
        let mut archive = zip::ZipWriter::new(fs::File::create(stage.download_path())?);
        let options = SimpleFileOptions::default();
        archive.add_directory("profiles/", options)?;
        for (name, data) in [
            (dirs::CLASH_CONFIG, "mixed-port: 7897"),
            (dirs::VERGE_CONFIG, "clash_core: verge-mihomo"),
            (
                dirs::PROFILE_YAML,
                "current: a\nitems:\n  - {uid: a, type: local, file: a.yaml, option: {merge: m}}\n  - {uid: m, type: merge, file: m.yaml}",
            ),
            ("profiles/a.yaml", "proxies: []"),
            ("profiles/m.yaml", "# Empty merge template"),
        ] {
            archive.start_file(name, options)?;
            archive.write_all(data.as_bytes())?;
        }
        archive.finish()?;
        stage.extract(&stage.download_path())?;
        let mut restored = stage.read_config().await?;
        let current = IVerge {
            webdav_password: Some("fixture-password".into()),
            ..IVerge::default()
        };
        stage.preserve_webdav(&mut restored.verge, &current).await?;
        assert!(!fs::read_to_string(stage.root.join(dirs::VERGE_CONFIG))?.contains("fixture-password"));
        assert_eq!(
            stage.read_config().await?.verge.webdav_password,
            current.webdav_password
        );
        let mut profiles = restored.profiles;
        profiles.current = Some("missing".into());
        assert!(validate_profiles(&profiles, &stage.profile_dir()).is_err());
        profiles.current = Some("a".into());
        profiles.items.as_mut().context("missing fixture items")?.truncate(1);
        assert!(validate_profiles(&profiles, &stage.profile_dir()).is_err());
        fs::write(stage.profile_dir().join("a.yaml"), "broken: [")?;
        assert!(stage.read_config().await.is_err());
        fs::remove_file(stage.profile_dir().join("a.yaml"))?;
        assert!(stage.read_config().await.is_err());
        Ok(())
    }

    #[test]
    fn late_install_failure_rolls_back_every_file_and_success_removes_stale_data() -> Result<()> {
        let temp = StagedBackup::new(&std::env::temp_dir())?;
        let home = &temp.root;
        fs::create_dir(temp.profile_dir())?;
        fs::write(temp.profile_dir().join("old.yaml"), "original")?;
        let files = [dirs::CLASH_CONFIG, dirs::PROFILE_YAML, DNS_CONFIG, dirs::VERGE_CONFIG];
        for name in files {
            fs::write(home.join(name), name)?;
        }
        for complete in [false, true] {
            let mut stage = StagedBackup::new(home)?;
            fs::create_dir(stage.profile_dir())?;
            fs::write(stage.profile_dir().join("new.yaml"), "new")?;
            fs::write(stage.root.join(dirs::CLASH_CONFIG), "new config")?;
            fs::write(stage.root.join(dirs::PROFILE_YAML), "new profiles")?;
            if complete {
                fs::write(stage.root.join(dirs::VERGE_CONFIG), "new verge")?;
                stage.install(home)?;
                assert!(!home.join(DNS_CONFIG).exists());
                assert!(!temp.profile_dir().join("old.yaml").exists());
                assert_eq!(fs::read_to_string(temp.profile_dir().join("new.yaml"))?, "new");
            } else {
                assert!(stage.install(home).is_err());
                for name in files {
                    assert_eq!(fs::read_to_string(home.join(name))?, name);
                }
                assert!(!temp.profile_dir().join("new.yaml").exists());
                assert_eq!(fs::read_to_string(temp.profile_dir().join("old.yaml"))?, "original");
            }
        }
        Ok(())
    }
}
