//! Refuse pre-0.16 Fleet state instead of migrating it.
//!
//! 0.16 migrated `~/.local/state/fleet-agent` and `<root>.fleet` once. 0.19 does not read or move
//! either shape: a host that still has the Fleet state root must be migrated with the 0.18 agent
//! first. The refusal fails closed; it never starts with half-adopted state.

use std::env;
use std::path::{Path, PathBuf};

const LEGACY_HOME_STATE_DIR: &str = ".local/state/fleet-agent";

/// Run before `Session::new()` for `stdio` and `doctor`.
pub fn run() -> Result<(), String> {
    let home = env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    check(&home)
}

fn check(home: &Path) -> Result<(), String> {
    let legacy = home.join(LEGACY_HOME_STATE_DIR);
    if legacy.exists() {
        return Err(format!(
            "MIGRATION_BLOCKED {} exists; migrate with tug-agent 0.18 first, then remove it and start 0.19",
            legacy.display()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct TempDir(PathBuf);

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn temp(name: &str) -> TempDir {
        let path =
            env::temp_dir().join(format!("tug-agent-migrate-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        TempDir(path)
    }

    #[test]
    fn refuses_a_fleet_agent_state_root() {
        let home = temp("fleet-root");
        fs::create_dir_all(home.0.join(LEGACY_HOME_STATE_DIR)).unwrap();
        let error = check(&home.0).unwrap_err();
        assert!(error.contains("MIGRATION_BLOCKED"), "{error}");
        assert!(error.contains("0.18"), "{error}");
        assert!(home.0.join(LEGACY_HOME_STATE_DIR).exists());
    }

    #[test]
    fn starts_without_a_fleet_agent_state_root() {
        let home = temp("clean-root");
        check(&home.0).unwrap();
    }
}
