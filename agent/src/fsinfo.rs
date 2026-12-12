//! Filesystem facts for the `doctor` report.
//!
//! `doctor` is diagnostic: it reads `statfs`/`statvfs` for the two agent state roots and never
//! creates, repairs or probes them by writing. An unknown filesystem stays `unknown`; a failed
//! stat call yields `writable: false` and zero bytes instead of aborting the report.

use std::collections::HashSet;
use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use serde_json::{json, Value};

/// The only warning code defined by protocol 1.4.
pub const STATE_FS_NETWORK: &str = "STATE_FS_NETWORK";

/// The network filesystems that make `flock`, `(dev,ino)` identity and the stat cache unreliable.
pub fn is_network_fs(fs_type: &str) -> bool {
    matches!(
        fs_type,
        "nfs" | "nfs4" | "cifs" | "smb" | "smbfs" | "9p" | "fuse.sshfs" | "afpfs"
    )
}

/// One state-root snapshot as returned in the `doctor` result.
#[derive(Debug, Clone)]
pub struct RootFacts {
    pub path: String,
    pub fs_type: String,
    pub network: bool,
    pub writable: bool,
    pub free_bytes: u64,
    pub total_bytes: u64,
}

impl RootFacts {
    pub fn to_json(&self) -> Value {
        json!({
            "path": self.path,
            "fsType": self.fs_type,
            "network": self.network,
            "writable": self.writable,
            "freeBytes": self.free_bytes,
            "totalBytes": self.total_bytes,
        })
    }
}

/// The facts of both state roots (`identity::state_root()` and `workspace::state_root()`).
pub fn state_root_facts() -> (RootFacts, RootFacts) {
    (
        facts(&crate::identity::state_root()),
        facts(&crate::workspace::state_root()),
    )
}

/// One warning per unique network state-root path. Both roots can be the same directory.
pub fn warnings(roots: &[RootFacts]) -> Vec<Value> {
    let mut seen = HashSet::new();
    roots
        .iter()
        .filter(|root| root.network && seen.insert(root.path.clone()))
        .map(|root| {
            json!({
                "code": STATE_FS_NETWORK,
                "path": root.path,
                "fsType": root.fs_type,
                "message": "state root is on a network filesystem; flock, (dev,ino) identity and the stat cache are not reliable here",
            })
        })
        .collect()
}

pub fn facts(path: &Path) -> RootFacts {
    let fs_type = statfs_type(path).unwrap_or_else(|| "unknown".to_string());
    let (free_bytes, total_bytes) = crate::workspace::free_space(path).unwrap_or((0, 0));
    RootFacts {
        path: path.display().to_string(),
        network: is_network_fs(&fs_type),
        writable: writable(path),
        fs_type,
        free_bytes,
        total_bytes,
    }
}

fn writable(path: &Path) -> bool {
    if !path.is_dir() {
        return false;
    }
    let Ok(path) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
}

#[cfg(target_os = "linux")]
fn statfs_type(path: &Path) -> Option<String> {
    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(c_path.as_ptr(), &mut stat) } != 0 {
        return None;
    }
    let magic = stat.f_type as u32 as u64;
    if magic == 0x6573_5546 {
        // statfs exposes only FUSE_SUPER_MAGIC; the mount table carries the subtype
        // (for example `fuse.sshfs`), which the network warning needs.
        if let Some(subtype) = fuse_mount_type(path) {
            return Some(subtype);
        }
    }
    Some(fs_type_name(magic).to_string())
}

#[cfg(target_os = "linux")]
fn fuse_mount_type(path: &Path) -> Option<String> {
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = std::fs::read_to_string("/proc/self/mounts").ok()?;
    let mut best: Option<(usize, String)> = None;
    for line in text.lines() {
        let mut fields = line.split_whitespace();
        let _device = fields.next()?;
        let mount = unescape_mount(fields.next()?);
        let fs_type = fields.next()?;
        let matches = path == Path::new(&mount)
            || (mount == "/" && path.starts_with("/"))
            || path.starts_with(format!("{mount}/"));
        if matches
            && best
                .as_ref()
                .is_none_or(|(length, _)| mount.len() > *length)
        {
            best = Some((mount.len(), fs_type.to_string()));
        }
    }
    best.map(|(_, fs_type)| fs_type)
}

/// `/proc/self/mounts` escapes spaces and control bytes as `\040`-style octal.
#[cfg(target_os = "linux")]
fn unescape_mount(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'\\' && index + 3 < bytes.len() {
            if let Some(octal) = value.get(index + 1..index + 4) {
                if let Ok(byte) = u8::from_str_radix(octal, 8) {
                    out.push(byte);
                    index += 4;
                    continue;
                }
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(target_os = "macos")]
fn statfs_type(path: &Path) -> Option<String> {
    let path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(path.as_ptr(), &mut stat) } != 0 {
        return None;
    }
    let name = unsafe { std::ffi::CStr::from_ptr(stat.f_fstypename.as_ptr()) }
        .to_string_lossy()
        .to_string();
    if name.is_empty() {
        None
    } else {
        Some(name)
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn statfs_type(_path: &Path) -> Option<String> {
    None
}

/// Map Linux `statfs.f_type` magic values. Unknown values are never guessed.
pub fn fs_type_name(magic: u64) -> &'static str {
    match magic {
        0xEF53 => "ext4",
        0x5846_5342 => "xfs",
        0x9123_683E => "btrfs",
        0x0102_1994 => "tmpfs",
        0x794C_7630 => "overlay",
        0x0000_6969 => "nfs",
        0xFF53_4D42 => "cifs",
        0xFE53_4D42 => "smb",
        0x0102_1997 => "9p",
        0x6573_5546 => "fuse",
        _ => "unknown",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(path: &str, fs_type: &str, network: bool) -> RootFacts {
        RootFacts {
            path: path.to_string(),
            fs_type: fs_type.to_string(),
            network,
            writable: true,
            free_bytes: 1,
            total_bytes: 2,
        }
    }

    #[test]
    fn known_magic_names_are_exact_and_unknown_is_not_guessed() {
        assert_eq!(fs_type_name(0xEF53), "ext4");
        assert_eq!(fs_type_name(0x0102_1994), "tmpfs");
        assert_eq!(fs_type_name(0x0000_6969), "nfs");
        assert_eq!(fs_type_name(0xDEAD_BEEF), "unknown");
    }

    #[test]
    fn network_classification_uses_the_fixed_list() {
        for name in [
            "nfs",
            "nfs4",
            "cifs",
            "smb",
            "smbfs",
            "9p",
            "fuse.sshfs",
            "afpfs",
        ] {
            assert!(is_network_fs(name), "{name} is a network filesystem");
        }
        for name in [
            "ext4", "tmpfs", "xfs", "btrfs", "overlay", "fuse", "unknown",
        ] {
            assert!(!is_network_fs(name), "{name} is not classified as network");
        }
    }

    #[test]
    fn a_missing_path_reports_unknown_and_is_not_writable() {
        let facts = facts(Path::new("/tug-does-not-exist/state"));
        assert_eq!(facts.path, "/tug-does-not-exist/state");
        assert_eq!(facts.fs_type, "unknown");
        assert!(!facts.network);
        assert!(!facts.writable);
        assert_eq!(facts.free_bytes, 0);
        assert_eq!(facts.total_bytes, 0);
        assert_eq!(
            facts.to_json()["fsType"],
            serde_json::Value::String("unknown".to_string())
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn mount_table_escapes_are_decoded_for_fuse_subtypes() {
        assert_eq!(unescape_mount("/srv/a\\040b"), "/srv/a b");
        assert_eq!(unescape_mount("/srv/plain"), "/srv/plain");
    }

    #[test]
    fn warnings_use_the_fixed_code_and_deduplicate_the_same_path() {
        let warnings = warnings(&[
            root("/state", "nfs", true),
            root("/state", "nfs", true),
            root("/workspace", "tmpfs", false),
            root("/other", "cifs", true),
        ]);
        assert_eq!(warnings.len(), 2);
        assert_eq!(warnings[0]["code"], STATE_FS_NETWORK);
        assert_eq!(warnings[0]["path"], "/state");
        assert_eq!(warnings[0]["fsType"], "nfs");
        assert!(warnings[0]["message"].as_str().unwrap().contains("flock"));
        assert_eq!(warnings[1]["path"], "/other");
    }
}
