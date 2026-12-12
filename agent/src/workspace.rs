//! Workspace registry, state files and the node-owned lease.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::model::{Entry, Manifest};

pub const STATE_DIR_MODE: u32 = 0o700;
pub const DEFAULT_LEASE_MS: u64 = 300_000;
pub const REPLICA_STATE_DIR: &str = "replicas";

/// Who owns the non-managed area of a replica root.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    /// Tug created the root (or the derived replica). It owns the whole non-excluded area.
    Created,
    /// Tug took over an existing root with `adopt=true`. It owns the paths it recorded plus
    /// paths that did not exist; anything else needs a grant.
    Adopted,
}

impl Default for Origin {
    /// A state file written before the ownership fields existed is adopted. That is the safe
    /// fallback: an unknown root is never treated as wholly owned.
    fn default() -> Self {
        Self::Adopted
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RootIdentity {
    pub dev: u64,
    pub ino: u64,
    /// Birth time of the root directory; absent when the filesystem does not report one.
    #[serde(default, rename = "birthNs")]
    pub birth_ns: Option<i64>,
}

/// How a recorded root identity compares with the object at the root path now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootComparison {
    /// Same device, inode and a compatible birth time.
    Same,
    /// Same inode and a recorded, equal birth time; the device number changed (reboot/remount).
    Renumbered,
    /// Not enough evidence to prove either identity; a human may consent to the current root.
    Unverifiable,
    /// Birth times prove a different object.
    Replaced,
}

impl RootIdentity {
    /// Classify the recorded identity against the current one. Birth time is decisive when both
    /// sides report one; an unrecorded birth time falls back to the remaining fields.
    pub fn compare(&self, current: &Self) -> RootComparison {
        if let (Some(recorded), Some(actual)) = (self.birth_ns, current.birth_ns) {
            if recorded != actual {
                return RootComparison::Replaced;
            }
        }
        if self.dev == current.dev && self.ino == current.ino {
            return RootComparison::Same;
        }
        if self.ino == current.ino && self.birth_ns.is_some() && self.birth_ns == current.birth_ns {
            return RootComparison::Renumbered;
        }
        RootComparison::Unverifiable
    }
}

/// A durable consent to remove or overwrite foreign paths under one compiled matcher.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnershipGrant {
    pub matcher_digest: String,
    pub foreign_digest: String,
    pub granted_at: u64,
}

/// The policy that produced the current committed manifest.
///
/// It is stored on every commit so a later sync can tell that an exclusion was removed and an
/// existing path would be overwritten. A pre-0.13 state may still carry `preserve` and
/// `deleteManaged`; those keys are ignored when the state loads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedPolicy {
    pub excludes: Vec<String>,
    /// The include prefixes that produced the current manifest. Empty means no restriction.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub only: Vec<String>,
    pub matcher_digest: String,
}

/// The identity of the object at `root`: a real directory, never a symlink or a file. A missing,
/// unreadable or symlinked root is `None`, which every caller treats as `Missing`.
pub fn current_root_identity(root: &Path) -> Option<RootIdentity> {
    use std::os::unix::fs::MetadataExt;
    fs::symlink_metadata(root)
        .ok()
        .filter(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
        .map(|metadata| RootIdentity {
            dev: metadata.dev(),
            ino: metadata.ino(),
            birth_ns: crate::stat::birth_ns(&metadata),
        })
}

fn consent_identity(identity: Option<&RootIdentity>) -> String {
    match identity {
        Some(identity) => format!(
            "{}:{}:{}",
            identity.dev,
            identity.ino,
            identity
                .birth_ns
                .map(|birth| birth.to_string())
                .unwrap_or_else(|| "-".into())
        ),
        None => "-".into(),
    }
}

/// Opaque consent token for accepting an unverifiable root identity. The controller never parses
/// it; it is recomputed by the agent from the same paths and identities.
pub fn root_consent_digest(
    state: &Path,
    root: &Path,
    expected: Option<&RootIdentity>,
    actual: &RootIdentity,
) -> String {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"tug-root-consent\0");
    bytes.extend_from_slice(state.as_os_str().as_bytes());
    bytes.push(0);
    bytes.extend_from_slice(root.as_os_str().as_bytes());
    bytes.push(0);
    bytes.extend_from_slice(consent_identity(expected).as_bytes());
    bytes.push(0);
    bytes.extend_from_slice(consent_identity(Some(actual)).as_bytes());
    format!("sha256:{}", crate::model::sha256_hex(&bytes))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceState {
    pub root: String,
    pub generation: u64,
    #[serde(rename = "manifestDigest")]
    pub manifest_digest: String,
    /// Digest of the policy that produced this generation. `None` for a legacy state file; a
    /// missing value only disables the fast no-op path.
    #[serde(default, rename = "policyDigest")]
    pub policy_digest: Option<String>,
    /// Tug-created or adopted. A legacy state without this field is adopted.
    #[serde(default)]
    pub origin: Origin,
    /// Durable ownership consent, valid only for its matcher digest and the current root identity.
    #[serde(default)]
    pub ownership: Option<OwnershipGrant>,
    /// The policy that produced the current manifest.
    #[serde(default)]
    pub policy: Option<AppliedPolicy>,
    /// The root identity recorded at adoption and at every commit. A mismatch is fatal.
    #[serde(default, rename = "rootIdentity")]
    pub root_identity: Option<RootIdentity>,
}

/// Bookkeeping for an unmanaged scratch workspace. It is not managed state: there is no
/// manifest, generation, claim or journal, and sync/preview/exec still refuse scratch.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScratchState {
    pub root: String,
    #[serde(rename = "createdAt")]
    pub created_at: u64,
    #[serde(default, rename = "installationId")]
    pub installation_id: Option<String>,
    /// Who owns the root. A legacy entry without the field is adopted, never deleted by TTL or
    /// removal. Only `created` may delete the root, and only with a recorded birth time and a
    /// matching identity.
    #[serde(default)]
    pub origin: Origin,
    #[serde(default, rename = "rootIdentity")]
    pub root_identity: Option<RootIdentity>,
    /// Last scratch open, exec or transfer. TTL falls back to `createdAt` when absent.
    #[serde(default, rename = "lastUsedAt")]
    pub last_used_at: Option<u64>,
}

pub const DEFAULT_SCRATCH_IDLE_MS: u64 = 168 * 60 * 60 * 1000;

/// `<stateRoot>/<id>/attached.json`: the durable registration of an attached source tree. The
/// root is never owned, created, moved or deleted by Tug; the marker records its identity so every
/// later operation can refuse a swapped root.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttachedState {
    pub version: u64,
    pub kind: String,
    pub root: String,
    #[serde(default, rename = "rootIdentity")]
    pub root_identity: Option<RootIdentity>,
    #[serde(rename = "attachedAt")]
    pub attached_at: u64,
    #[serde(default, rename = "installationId")]
    pub installation_id: Option<String>,
}

pub fn attached_file(state: &Path) -> PathBuf {
    state.join("attached.json")
}

pub fn pending_dir(state: &Path) -> PathBuf {
    state.join("pending")
}
pub fn attach_lock_path(state: &Path) -> PathBuf {
    state.join("attach.lock")
}
pub fn is_attached(state: &Path) -> bool {
    attached_file(state).exists()
}

pub fn read_attached(state: &Path) -> Result<Option<AttachedState>, String> {
    read_attached_kind(state, "attached")
}

pub fn read_attached_root(state: &Path) -> Result<Option<AttachedState>, String> {
    read_attached_kind(state, "attached-root")
}

fn read_attached_kind(state: &Path, kind: &str) -> Result<Option<AttachedState>, String> {
    let file = attached_file(state);
    let text = match fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_message(error)),
    };
    let value: AttachedState = serde_json::from_str(&text)
        .map_err(|error| format!("STORE_CORRUPT attached state is corrupt: {error}"))?;
    if value.kind != kind {
        return Err(format!(
            "STORE_CORRUPT {} has an unknown kind",
            file.display()
        ));
    }
    Ok(Some(value))
}

/// Parse either an attachment marker or a secondary-root marker. The registry overlap scan uses
/// this; an unknown kind is corrupt, not skipped.
pub fn read_attached_any(state: &Path) -> Result<Option<AttachedState>, String> {
    let file = attached_file(state);
    let text = match fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_message(error)),
    };
    let value: AttachedState = serde_json::from_str(&text)
        .map_err(|error| format!("STORE_CORRUPT attached state is corrupt: {error}"))?;
    if value.kind != "attached" && value.kind != "attached-root" {
        return Err(format!(
            "STORE_CORRUPT {} has an unknown kind",
            file.display()
        ));
    }
    Ok(Some(value))
}

/// The state directory of one secondary root: `<stateRoot>/<attachment>@<root>`.
pub fn attached_root_state(base_state: &Path, name: &str) -> PathBuf {
    let base = base_state
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    base_state.with_file_name(format!("{base}@{name}"))
}

pub fn validate_root_name(name: &str) -> Result<(), String> {
    let valid = !name.is_empty()
        && !name.contains('@')
        && name
            .chars()
            .next()
            .map(|first| first.is_ascii_lowercase() || first.is_ascii_digit())
            .unwrap_or(false)
        && name.chars().all(|character| {
            character.is_ascii_lowercase()
                || character.is_ascii_digit()
                || "._-".contains(character)
        });
    if valid {
        Ok(())
    } else {
        Err(format!(
            "INVALID_REQUEST invalid attached root name {name:?}"
        ))
    }
}

/// Every registered secondary root of one attachment, sorted by name. A corrupt child marker is
/// returned as an error: the attachment cannot claim a complete root set without it.
pub fn attached_roots(base_state: &Path) -> Result<Vec<(String, AttachedState)>, String> {
    let base = base_state
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    let Some(parent) = base_state.parent() else {
        return Ok(Vec::new());
    };
    let entries = match fs::read_dir(parent) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(io_message(error)),
    };
    let prefix = format!("{base}@");
    let mut roots = Vec::new();
    for entry in entries {
        let entry = entry.map_err(io_message)?;
        if !entry.path().is_dir() {
            continue;
        }
        let id = entry.file_name().to_string_lossy().to_string();
        let Some(name) = id.strip_prefix(&prefix) else {
            continue;
        };
        if name.is_empty() || name.contains('@') {
            continue;
        }
        validate_root_name(name)?;
        let Some(state) = read_attached_root(&entry.path())? else {
            continue;
        };
        roots.push((name.to_string(), state));
    }
    roots.sort_by(|left, right| left.0.as_bytes().cmp(right.0.as_bytes()));
    Ok(roots)
}

/// Lexical path form for the config/registry set comparison. It never follows a symlink or
/// touches the root: a replaced secondary root must not make the primary attachment unusable.
fn lexical_root(value: &str) -> Result<String, String> {
    let expanded;
    let value = if let Some(rest) = value.strip_prefix("~/") {
        let home = std::env::var("HOME").map_err(|_| "HOME is not set".to_string())?;
        expanded = format!("{home}/{rest}");
        expanded.as_str()
    } else {
        value
    };
    let path = Path::new(value);
    if !path.is_absolute() {
        return Err(format!("attached root {value:?} must be absolute"));
    }
    let mut out = PathBuf::from("/");
    for part in path.components() {
        match part {
            std::path::Component::RootDir => {}
            std::path::Component::Normal(value) => out.push(value),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::Prefix(_) => {
                return Err(format!("attached root {value:?} is not absolute"))
            }
        }
    }
    Ok(out.to_string_lossy().to_string())
}

fn requested_roots(
    expected: Option<&BTreeMap<String, String>>,
) -> Result<BTreeMap<String, String>, String> {
    let mut requested = BTreeMap::new();
    for (name, root) in expected.into_iter().flatten() {
        validate_root_name(name)?;
        requested.insert(name.clone(), lexical_root(root)?);
    }
    Ok(requested)
}

/// Refuse a controller root set that differs from the registered one. There is no merge: the
/// config is the one source of truth and a stale controller must re-read it.
fn verify_attached_roots(
    base_state: &Path,
    expected: Option<&BTreeMap<String, String>>,
) -> Result<(), OpenError> {
    let requested = requested_roots(expected).map_err(OpenError::from)?;
    let registered: BTreeMap<String, String> = attached_roots(base_state)
        .map_err(OpenError::from)?
        .into_iter()
        .map(|(name, state)| (name, lexical_root(&state.root).unwrap_or(state.root)))
        .collect();
    let same = requested.len() == registered.len()
        && requested.iter().all(|(name, root)| {
            registered
                .get(name)
                .map(|stored| same_root(stored, Path::new(root)))
                .unwrap_or(false)
        })
        && registered.iter().all(|(name, root)| {
            requested
                .get(name)
                .map(|wanted| same_root(root, Path::new(wanted)))
                .unwrap_or(false)
        });
    if same {
        Ok(())
    } else {
        Err(OpenError::with_data(
            "ROOT_MISMATCH",
            "the configured attached roots differ from the registered roots",
            serde_json::json!({
                "reason": "roots",
                "reaccept": false,
                "registered": registered,
                "requested": requested,
            }),
        ))
    }
}

pub fn write_attached(state: &Path, value: &AttachedState) -> Result<(), String> {
    ensure_dir(state)?;
    set_mode(state, STATE_DIR_MODE)?;
    write_json_atomic(&attached_file(state), value)?;
    set_mode(&attached_file(state), 0o600)?;
    Ok(())
}

/// The pending write journal entry of one stream. `parent` and `name` name the target; `temp`
/// and its inode identify the one file a replay may unlink. The journal is additive: a reader
/// that only knows `parent` and `name` still sees a valid entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingWrite {
    pub parent: String,
    pub name: String,
    /// Secondary root name; absent means the primary root.
    #[serde(default)]
    pub root: Option<String>,
    #[serde(default)]
    pub temp: Option<String>,
    #[serde(default, rename = "ino")]
    pub ino: Option<u64>,
    #[serde(default, rename = "dev")]
    pub dev: Option<u64>,
}

pub fn pending_path(state: &Path, owner: &str, stream: u32) -> PathBuf {
    pending_dir(state).join(format!("{owner}-{stream}.json"))
}

pub fn write_pending(
    state: &Path,
    owner: &str,
    stream: u32,
    pending: &PendingWrite,
) -> Result<(), String> {
    let directory = pending_dir(state);
    ensure_dir(&directory)?;
    set_mode(&directory, STATE_DIR_MODE)?;
    let file = pending_path(state, owner, stream);
    write_json_atomic(&file, pending)?;
    set_mode(&file, 0o600)?;
    Ok(())
}

pub fn clear_pending(state: &Path, owner: &str, stream: u32) -> Result<(), String> {
    match fs::remove_file(pending_path(state, owner, stream)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io_message(error)),
    }
}
/// The secondary roots of one attachment with their identity label. A broken child is reported,
/// never hidden and never allowed to break the primary root's status.
pub fn attached_roots_json(base_state: &Path) -> Vec<serde_json::Value> {
    attached_roots(base_state)
        .unwrap_or_default()
        .into_iter()
        .map(|(name, state)| {
            let current = crate::fsat::identity_at_path(Path::new(&state.root));
            let identity = match (&state.root_identity, current) {
                (_, None) => "missing",
                (Some(recorded), Some(actual)) => match recorded.compare(&actual) {
                    RootComparison::Same => "same",
                    RootComparison::Renumbered => "renumbered",
                    RootComparison::Unverifiable => "unverifiable",
                    RootComparison::Replaced => "replaced",
                },
                (None, Some(_)) => "unverifiable",
            };
            serde_json::json!({
                "rootName": name,
                "root": state.root,
                "rootIdentity": state.root_identity,
                "identity": identity,
            })
        })
        .collect()
}

pub fn attach_status(workspace: &Workspace) -> Option<serde_json::Value> {
    let attached = read_attached(&workspace.state).ok().flatten()?;
    let current = crate::fsat::identity_at_path(&workspace.root);
    let identity = match (attached.root_identity, current) {
        (_, None) => "missing",
        (Some(recorded), Some(actual)) => match recorded.compare(&actual) {
            RootComparison::Same => "same",
            RootComparison::Renumbered => "renumbered",
            RootComparison::Unverifiable => "unverifiable",
            RootComparison::Replaced => "replaced",
        },
        (None, Some(_)) => "unverifiable",
    };
    let mut value = serde_json::json!({
        "workspaceId": workspace.id,
        "root": workspace.root,
        "kind": "attached",
        "state": "ATTACHED",
        "generation": 0,
        "manifestDigest": Manifest::empty().digest,
        "rootIdentity": attached.root_identity,
        "identity": identity,
        "recovery": false,
    });
    let roots = attached_roots_json(&workspace.state);
    if !roots.is_empty() {
        value["roots"] = serde_json::json!(roots);
    }
    Some(value)
}

pub fn scratch_lock_path(state: &Path) -> PathBuf {
    state.join("scratch.lock")
}

/// Whether an exclusive scratch lock can be taken now. A missing lock is free. This probe never
/// creates the file and never follows a symlink: it opens the existing path read-write.
pub fn scratch_lock_is_free(state: &Path) -> bool {
    let path = scratch_lock_path(state);
    if !path.exists() {
        return true;
    }
    let Ok(file) = OpenOptions::new().read(true).write(true).open(&path) else {
        return false;
    };
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if result == 0 {
        unsafe {
            libc::flock(file.as_raw_fd(), libc::LOCK_UN);
        }
        true
    } else {
        false
    }
}

/// Take a shared scratch lock for an exec or transfer. A remove or TTL sweep holds the exclusive
/// lock only while it stages the entry, so a shared acquisition that collides is retried briefly
/// like a claim probe. The lock is held until the file description is dropped.
pub fn acquire_scratch_shared(state: &Path) -> Result<File, String> {
    let path = scratch_lock_path(state);
    for attempt in 0..5 {
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&path)
            .map_err(io_message)?;
        let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) };
        if result == 0 {
            let _ = set_mode(&path, 0o600);
            return Ok(file);
        }
        if attempt == 4 {
            return Err("WORKSPACE_BUSY the scratch workspace is being removed".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    Err("WORKSPACE_BUSY the scratch workspace is being removed".into())
}

/// Take the exclusive scratch lock non-blocking. `None` means a job or transfer holds it.
pub fn acquire_scratch_exclusive(state: &Path) -> Result<Option<File>, String> {
    ensure_dir(state)?;
    let path = scratch_lock_path(state);
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&path)
        .map_err(io_message)?;
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if result == 0 {
        let _ = set_mode(&path, 0o600);
        Ok(Some(file))
    } else {
        Ok(None)
    }
}

/// Refresh `lastUsedAt` for a registered scratch entry. Advisory: a removed entry is not recreated.
pub fn touch_scratch(state: &Path, now: u64) -> Result<(), String> {
    let _lock = registry_lock()?;
    if !state.join("scratch.json").exists() {
        return Ok(());
    }
    let text = fs::read_to_string(state.join("scratch.json")).map_err(io_message)?;
    let mut scratch: ScratchState =
        serde_json::from_str(&text).map_err(|error| error.to_string())?;
    scratch.last_used_at = Some(now);
    write_json_atomic(&state.join("scratch.json"), &scratch)
}

/// Bytes available and total on the filesystem holding `path` (`statvfs`). Advisory preflight.
pub fn free_space(path: &Path) -> Option<(u64, u64)> {
    use std::ffi::CString;
    let path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut stat) } != 0 {
        return None;
    }
    let fragment = stat.f_frsize as u64;
    Some((
        (stat.f_bavail as u64).saturating_mul(fragment),
        (stat.f_blocks as u64).saturating_mul(fragment),
    ))
}

/// One materialized tree: replica 0 (the configured root, whose state lives in the workspace
/// state directory) or a derived replica (`<root>.tug/replicas/<id>`).
#[derive(Clone)]
pub struct Replica {
    pub workspace_id: String,
    pub id: u64,
    pub root: PathBuf,
    /// Directory holding this replica's `state.json`, `manifest.json`, `journal.json`, `stat.json`
    /// and claim metadata. Replica 0 uses the workspace state directory itself.
    pub state: PathBuf,
    /// The workspace-level content-addressed store (`blobs/`, `manifests/`, `pins/`), shared by
    /// every replica of the workspace.
    pub store: PathBuf,
    pub generation: u64,
    pub manifest: Manifest,
    pub policy_digest: Option<String>,
    pub origin: Origin,
    pub ownership: Option<OwnershipGrant>,
    pub policy: Option<AppliedPolicy>,
    pub root_identity: Option<RootIdentity>,
}

#[allow(dead_code)]
impl Replica {
    pub fn state_file(&self) -> PathBuf {
        self.state.join("state.json")
    }

    pub fn manifest_file(&self) -> PathBuf {
        self.state.join("manifest.json")
    }

    pub fn journal_file(&self) -> PathBuf {
        self.state.join("journal.json")
    }

    pub fn stat_file(&self) -> PathBuf {
        self.state.join("stat.json")
    }

    pub fn claim_lock(&self) -> PathBuf {
        if self.id == 0 {
            self.state.join("lease.lock")
        } else {
            self.state.join("claim.lock")
        }
    }

    pub fn claim_meta(&self) -> PathBuf {
        self.state.join("claim.json")
    }

    /// Load a committed snapshot. A derived replica without `state.json` is a fresh, empty
    /// replica: generation 0 and the empty manifest.
    pub fn load(
        workspace_id: &str,
        id: u64,
        root: PathBuf,
        state: PathBuf,
    ) -> Result<Replica, String> {
        let store = store_root_for(id, &state);
        let state_file = state.join("state.json");
        let manifest_file = state.join("manifest.json");
        if !state_file.exists() {
            if id == 0 {
                return Err(format!("workspace {workspace_id} has no state file"));
            }
            return Ok(Replica {
                workspace_id: workspace_id.to_string(),
                id,
                root,
                state,
                store,
                generation: 0,
                manifest: Manifest::empty(),
                policy_digest: None,
                // Tug creates derived replica roots and materializes them from the store.
                origin: Origin::Created,
                ownership: None,
                policy: None,
                root_identity: None,
            });
        }
        let value: WorkspaceState =
            serde_json::from_str(&fs::read_to_string(&state_file).map_err(io_message)?)
                .map_err(|error| format!("STORE_CORRUPT workspace state is corrupt: {error}"))?;
        if !same_root(&value.root, &root) {
            return Err(format!(
                "replica {id} of workspace {workspace_id} is registered at {} not {}",
                value.root,
                root.display()
            ));
        }
        let manifest: Manifest =
            serde_json::from_str(&fs::read_to_string(&manifest_file).map_err(io_message)?)
                .map_err(|error| format!("STORE_CORRUPT workspace manifest is corrupt: {error}"))?;
        Ok(Replica {
            workspace_id: workspace_id.to_string(),
            id,
            root,
            state,
            store,
            generation: value.generation,
            manifest,
            policy_digest: value.policy_digest,
            origin: value.origin,
            ownership: value.ownership,
            policy: value.policy,
            root_identity: value.root_identity,
        })
    }

    pub fn to_state(&self) -> WorkspaceState {
        WorkspaceState {
            root: self.root.to_string_lossy().to_string(),
            generation: self.generation,
            manifest_digest: self.manifest.digest.clone(),
            policy_digest: self.policy_digest.clone(),
            origin: self.origin,
            ownership: self.ownership.clone(),
            policy: self.policy.clone(),
            root_identity: self
                .root_identity
                .or_else(|| current_root_identity(&self.root)),
        }
    }

    pub fn is_managed(&self) -> bool {
        self.state_file().exists()
    }
}

#[derive(Clone)]
pub struct Workspace {
    pub id: String,
    pub root: PathBuf,
    pub state: PathBuf,
    pub generation: u64,
    pub manifest: Manifest,
    pub recovery: Option<String>,
    /// State at the moment the metadata was read under the registry lock.
    pub state_label: &'static str,
    pub policy_digest: Option<String>,
    pub origin: Origin,
    pub ownership: Option<OwnershipGrant>,
    pub policy: Option<AppliedPolicy>,
    pub root_identity: Option<RootIdentity>,
}

#[allow(dead_code)]
impl Workspace {
    pub fn replica0(&self) -> Replica {
        Replica {
            workspace_id: self.id.clone(),
            id: 0,
            root: self.root.clone(),
            state: self.state.clone(),
            store: self.state.clone(),
            generation: self.generation,
            manifest: self.manifest.clone(),
            policy_digest: self.policy_digest.clone(),
            origin: self.origin,
            ownership: self.ownership.clone(),
            policy: self.policy.clone(),
            root_identity: self.root_identity,
        }
    }

    pub fn replica(&self, id: u64) -> Result<Replica, String> {
        if id == 0 {
            return Replica::load(&self.id, 0, self.root.clone(), self.state.clone());
        }
        Replica::load(
            &self.id,
            id,
            replica_root(&self.root, id),
            replica_state(&self.state, id),
        )
    }
}

/// The workspace-level store root for a replica state directory.
pub fn store_root_for(id: u64, state: &Path) -> PathBuf {
    if id == 0 {
        return state.to_path_buf();
    }
    state
        .parent()
        .and_then(|parent| parent.parent())
        .map(|parent| parent.to_path_buf())
        .unwrap_or_else(|| state.to_path_buf())
}

/// `<root>.tug`, the sibling directory that stores derived replica roots. It is never a child
/// of the managed root, so the managed manifest never sees it.
pub fn tug_dir(root: &Path) -> PathBuf {
    let name = root
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "workspace".into());
    root.with_file_name(format!("{name}.tug"))
}

pub fn replica_root(root: &Path, id: u64) -> PathBuf {
    if id == 0 {
        return root.to_path_buf();
    }
    tug_dir(root).join("replicas").join(id.to_string())
}

pub fn replica_state(state: &Path, id: u64) -> PathBuf {
    if id == 0 {
        return state.to_path_buf();
    }
    state.join(REPLICA_STATE_DIR).join(id.to_string())
}

/// One replica's claim file from the workspace-level state directory: replica 0 uses
/// `<state>/lease.lock`, a derived replica `<state>/replicas/<id>/claim.lock`. The name is shared
/// by exclusive claims, the read-only probe and the shared transfer/artifact guard. A `Replica`
/// already carries its own state directory and uses `Replica::claim_lock` instead.
pub fn claim_lock_path(state: &Path, id: u64) -> PathBuf {
    replica_state(state, id).join(if id == 0 { "lease.lock" } else { "claim.lock" })
}

/// Whether a journal file exists. A journal alone does not mean RECOVERY (see `recovery_for`).
pub fn journal_exists(state: &Path) -> bool {
    state.join("journal.json").exists()
}

/// The journal schema this agent writes and resumes. `sync::SCHEMA` aliases this value; there is
/// one source of truth for the number.
pub const JOURNAL_SCHEMA: u64 = 3;

/// Refuse a journal from another protocol contract before any caller can resume or discard it.
///
/// An older or newer journal is finished with the agent that wrote it or moved aside deliberately
/// per SPEC 7.7. This function never mutates the state directory and never advises deleting it.
pub fn ensure_journal_schema(value: &serde_json::Value) -> Result<(), String> {
    let schema = value
        .get("schema")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(1);
    let has_matcher = value
        .get("matcherDigest")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|digest| !digest.is_empty());
    if schema < JOURNAL_SCHEMA || (schema == JOURNAL_SCHEMA && !has_matcher) {
        return Err(format!(
            "STATE_TOO_OLD this journal uses schema {schema}, older than this agent's schema {JOURNAL_SCHEMA}; finish it with the agent that wrote it or move it aside deliberately per SPEC 7.7"
        ));
    }
    if schema > JOURNAL_SCHEMA {
        return Err(format!(
            "STATE_TOO_NEW this journal uses schema {schema}, newer than this agent's schema {JOURNAL_SCHEMA}; finish it with the newer agent or move it aside deliberately per SPEC 7.7"
        ));
    }
    Ok(())
}

/// Probe a claim lock without creating it or waiting. `true` means the replica is free.
pub fn claim_is_free(lock: &Path) -> bool {
    if !lock.exists() {
        return true;
    }
    let Ok(file) = OpenOptions::new().read(true).open(lock) else {
        // A file we cannot open is not safe to select; report it as held so selection moves on.
        return false;
    };
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) };
    if result == 0 {
        unsafe {
            libc::flock(file.as_raw_fd(), libc::LOCK_UN);
        }
        true
    } else {
        false
    }
}

/// Whether an existing claim file is held by any holder, exclusive or shared. A missing file is
/// free; the probe never creates it. Used by the admin removal guard, where a running managed
/// transfer or artifact read holds the file shared and must block removal. Pool selection keeps
/// the non-blocking shared probe in `claim_is_free`.
pub fn claim_is_held(lock: &Path) -> bool {
    if !lock.exists() {
        return false;
    }
    let Ok(file) = OpenOptions::new().read(true).write(true).open(lock) else {
        // A file we cannot open is not safe to delete under; report it as held.
        return true;
    };
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if result == 0 {
        unsafe {
            libc::flock(file.as_raw_fd(), libc::LOCK_UN);
        }
        false
    } else {
        true
    }
}

/// S7: a journal alone never means RECOVERY. A journal with a free claim is stale (STALE); a
/// journal with a held claim is a live sync (SYNCING).
pub fn recovery_for(state: &Path, claim_lock: &Path) -> bool {
    journal_exists(state) && claim_is_free(claim_lock)
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkspaceProbe {
    pub state: &'static str,
    pub root: String,
    pub generation: u64,
    #[serde(rename = "manifestDigest")]
    pub manifest_digest: String,
    pub recovery: bool,
}

#[derive(Default)]
pub struct Registry {
    workspaces: HashMap<String, Workspace>,
}

#[allow(dead_code)]
impl Registry {
    pub fn get(&self, id: &str) -> Option<&Workspace> {
        self.workspaces.get(id)
    }

    pub fn get_mut(&mut self, id: &str) -> Option<&mut Workspace> {
        self.workspaces.get_mut(id)
    }

    pub fn ids(&self) -> Vec<String> {
        self.workspaces.keys().cloned().collect()
    }

    pub fn insert(&mut self, workspace: Workspace) {
        self.workspaces.insert(workspace.id.clone(), workspace);
    }
}

pub fn validate_workspace_id(id: &str) -> Result<(), String> {
    let valid = !id.is_empty()
        && id
            .chars()
            .next()
            .map(|first| first.is_ascii_lowercase() || first.is_ascii_digit())
            .unwrap_or(false)
        && id.chars().all(|character| {
            character.is_ascii_lowercase()
                || character.is_ascii_digit()
                || "._-".contains(character)
        });
    if valid {
        if id.ends_with(".managed-legacy") {
            return Err(format!(
                "INVALID_REQUEST invalid workspace id {id:?}: the .managed-legacy suffix is reserved for Tug's conversion backup"
            ));
        }
        Ok(())
    } else {
        Err(format!("INVALID_REQUEST invalid workspace id {id:?}"))
    }
}

/// Resolve the nearest existing ancestor and append the missing components.
/// The result is the real path the agent will operate on, not a path alias.
fn canonicalize_lenient(path: &Path) -> Result<PathBuf, String> {
    let mut missing = Vec::new();
    let mut current = path.to_path_buf();
    loop {
        match fs::symlink_metadata(&current) {
            Ok(_) => break,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let name = current
                    .file_name()
                    .ok_or_else(|| format!("cannot resolve {}", path.display()))?
                    .to_os_string();
                missing.push(name);
                current = current
                    .parent()
                    .ok_or_else(|| format!("cannot resolve {}", path.display()))?
                    .to_path_buf();
            }
            Err(error) => {
                return Err(format!("cannot resolve {}: {error}", path.display()));
            }
        }
    }
    let mut resolved = fs::canonicalize(&current)
        .map_err(|error| format!("cannot resolve {}: {error}", current.display()))?;
    for component in missing.iter().rev() {
        resolved.push(component);
    }
    Ok(resolved)
}

pub fn resolve_root(input: &str) -> Result<PathBuf, String> {
    let expanded = if let Some(rest) = input.strip_prefix("~/") {
        let home = std::env::var("HOME").map_err(|_| "HOME is not set".to_string())?;
        PathBuf::from(home).join(rest)
    } else {
        PathBuf::from(input)
    };
    if !expanded.is_absolute() {
        return Err(format!("root {input:?} must be absolute or start with ~/"));
    }
    let normalized = expanded.to_string_lossy().trim_end_matches('/').to_string();
    let parts: Vec<&str> = normalized
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    let home = std::env::var("HOME").unwrap_or_default();
    let home_normalized = home.trim_end_matches('/');
    let forbidden = [
        "/", "/home", "/root", "/usr", "/etc", "/var", "/srv", "/opt", "/bin", "/lib", "/nix",
        "/boot", "/tmp",
    ];
    if parts.len() < 2 || forbidden.contains(&normalized.as_str()) || normalized == home_normalized
    {
        return Err(format!("root {input:?} is too broad for a replica"));
    }
    let canonical = canonicalize_lenient(Path::new(&normalized))?;
    // Re-check the real path: a symlinked alias must not turn a narrow input
    // into a broad or forbidden root.
    let canonical_text = canonical
        .to_string_lossy()
        .trim_end_matches('/')
        .to_string();
    let canonical_parts: Vec<&str> = canonical_text
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    if canonical_parts.len() < 2
        || forbidden.contains(&canonical_text.as_str())
        || canonical_text == home_normalized
    {
        return Err(format!(
            "root {input:?} resolves to a root that is too broad"
        ));
    }
    Ok(canonical)
}

/// Whether a state file's stored root string names the same root path. Exposed so pool retention
/// applies the same rule `Replica::load` uses.
pub fn root_path_matches(value: &str, root: &Path) -> bool {
    same_root(value, root)
}

fn same_root(value: &str, root: &Path) -> bool {
    let stored = Path::new(value);
    if stored == root {
        return true;
    }
    // The stored path and the in-memory root may spell the same location differently: macOS
    // canonicalizes /var to /private/var, and a caller may hold either spelling. Resolve both
    // sides; a root that has been removed still falls back to the lexical equality above.
    let Ok(stored) = canonicalize_lenient(stored) else {
        return false;
    };
    let Ok(root) = canonicalize_lenient(root) else {
        return false;
    };
    stored == root
}

/// Rename every pair in order. If one fails, move the completed renames back in reverse order so
/// the caller never observes a half-applied removal or eviction. The caller holds the registry
/// lock, so the sources cannot be recreated between the renames.
pub fn rename_all_or_rollback(moves: &[(PathBuf, PathBuf)]) -> Result<(), String> {
    let mut done: Vec<(PathBuf, PathBuf)> = Vec::new();
    for (from, to) in moves {
        if let Err(error) = fs::rename(from, to) {
            let mut rolled_back = Vec::new();
            for (done_from, done_to) in done.iter().rev() {
                if let Err(undo) = fs::rename(done_to, done_from) {
                    rolled_back.push(format!(
                        "{} -> {}: {undo}",
                        done_to.display(),
                        done_from.display()
                    ));
                }
            }
            let rollback = if rolled_back.is_empty() {
                String::new()
            } else {
                format!("; rollback failed: {}", rolled_back.join(", "))
            };
            return Err(format!(
                "could not move {} to {}: {error}{rollback}",
                from.display(),
                to.display()
            ));
        }
        done.push((from.clone(), to.clone()));
    }
    Ok(())
}

/// Serializes root reservation across agent processes. The flock is released
/// when the handle drops or the process dies.
pub fn registry_lock() -> Result<File, String> {
    let root = state_root();
    ensure_dir(&root)?;
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join(".registry.lock"))
        .map_err(io_message)?;
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
    if result != 0 {
        return Err(format!(
            "could not lock the workspace registry: {}",
            io::Error::last_os_error()
        ));
    }
    Ok(file)
}

/// A name Tug itself uses in the state root: crash tombstones (`.remove-*`), the registry lock
/// file and the `.managed-legacy` conversion backup. Such an entry is never a registered
/// workspace, even when it still holds a `state.json` or `manifest.json`.
pub fn is_internal_state_name(name: &str) -> bool {
    name.starts_with('.') || name.ends_with(".managed-legacy")
}

fn assert_root_unowned(id: &str, root: &Path) -> Result<(), String> {
    let base = state_root();
    let entries = match fs::read_dir(&base) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            assert_tug_dir_safe(root)?;
            return Ok(());
        }
        Err(error) => return Err(io_message(error)),
    };
    let our_tug = tug_dir(root);
    for entry in entries {
        let entry = entry.map_err(|error| {
            format!("WORKSPACE_ROOT_CONFLICT cannot read the workspace registry: {error}")
        })?;
        let other = entry.file_name().to_string_lossy().to_string();
        if other == id || is_internal_state_name(&other) || !entry.path().is_dir() {
            continue;
        }
        let state_file = entry.path().join("state.json");
        let scratch_file = entry.path().join("scratch.json");
        let attached_file = entry.path().join("attached.json");
        let stored_root = if state_file.exists() {
            let text = fs::read_to_string(&state_file).map_err(|error| {
                format!(
                    "WORKSPACE_ROOT_CONFLICT cannot verify workspace {other} at {}: {error}",
                    state_file.display()
                )
            })?;
            let value = serde_json::from_str::<WorkspaceState>(&text).map_err(|error| {
                format!(
                    "WORKSPACE_ROOT_CONFLICT workspace {other} has a corrupt state file {}: {error}",
                    state_file.display()
                )
            })?;
            value.root
        } else if scratch_file.exists() {
            // Scratch is unmanaged bookkeeping: an unreadable file cannot prove ownership of a
            // root, and it must not block opening an unrelated root. A state.json still blocks.
            let Ok(text) = fs::read_to_string(&scratch_file) else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<ScratchState>(&text) else {
                continue;
            };
            value.root
        } else if attached_file.exists() {
            // An attached registration claims its root just like a managed workspace, but it
            // owns no content. A corrupt marker is a failed reservation, never skipped.
            let text = fs::read_to_string(&attached_file).map_err(|error| {
                format!(
                    "WORKSPACE_ROOT_CONFLICT cannot verify attached workspace {other} at {}: {error}",
                    attached_file.display()
                )
            })?;
            let value = serde_json::from_str::<AttachedState>(&text).map_err(|error| {
                format!(
                    "WORKSPACE_ROOT_CONFLICT attached workspace {other} has a corrupt attached.json {}: {error}",
                    attached_file.display()
                )
            })?;
            value.root
        } else {
            continue;
        };
        let other_root = canonicalize_lenient(Path::new(&stored_root))?;
        let other_tug = tug_dir(&other_root);
        let overlaps = |left: &Path, right: &Path| {
            left == right || left.starts_with(right) || right.starts_with(left)
        };
        if overlaps(root, &other_root)
            || overlaps(&our_tug, &other_root)
            || overlaps(root, &other_tug)
            || overlaps(&our_tug, &other_tug)
        {
            return Err(format!(
                "WORKSPACE_ROOT_CONFLICT root {} overlaps workspace {other} at {}; use a distinct, non-nested root per workspace",
                root.display(),
                other_root.display()
            ));
        }
    }
    assert_tug_dir_safe(root)?;
    Ok(())
}

/// The derived-replica directory is a sibling of the managed root. It must be a real directory,
/// never a symlink: a symlinked `.tug` would let derived replicas escape the root guard.
pub fn assert_tug_dir_safe(root: &Path) -> Result<(), String> {
    let tug = tug_dir(root);
    match fs::symlink_metadata(&tug) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() {
                return Err(format!(
                    "WORKSPACE_ROOT_CONFLICT replica directory {} must not be a symlink",
                    tug.display()
                ));
            }
            if !metadata.is_dir() {
                return Err(format!(
                    "WORKSPACE_ROOT_CONFLICT replica directory {} is not a directory",
                    tug.display()
                ));
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(io_message(error)),
    }
    for child in ["replicas", "trash"] {
        let path = tug.join(child);
        match fs::symlink_metadata(&path) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(format!(
                        "WORKSPACE_ROOT_CONFLICT replica directory {} must be a real directory",
                        path.display()
                    ));
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(io_message(error)),
        }
    }
    Ok(())
}

/// A replica state container must be a real directory. A symlink at `<state>/replicas` would let
/// removal enumerate and delete paths outside the workspace state root.
pub fn assert_replica_state_dir_safe(state: &Path) -> Result<(), String> {
    let path = state.join(REPLICA_STATE_DIR);
    match fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => Err(format!(
            "WORKSPACE_ROOT_CONFLICT replica state directory {} must be a real directory",
            path.display()
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io_message(error)),
    }
}

/// A derived replica root must not overlap another workspace's real root, its `.tug`, or the
/// workspace's own root.
pub fn assert_replica_root_available(
    id: &str,
    root: &Path,
    replica_root: &Path,
) -> Result<(), String> {
    let our_root = canonicalize_lenient(root)?;
    if replica_root == our_root
        || replica_root.starts_with(&our_root)
        || our_root.starts_with(replica_root)
    {
        return Err(format!(
            "WORKSPACE_ROOT_CONFLICT replica root {} collides with workspace {id} at {}",
            replica_root.display(),
            our_root.display()
        ));
    }
    let base = state_root();
    let entries = match fs::read_dir(&base) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(io_message(error)),
    };
    for entry in entries {
        let entry = entry.map_err(|error| {
            format!("WORKSPACE_ROOT_CONFLICT cannot read the workspace registry: {error}")
        })?;
        let other = entry.file_name().to_string_lossy().to_string();
        if other == id || is_internal_state_name(&other) || !entry.path().is_dir() {
            continue;
        }
        let state_file = entry.path().join("state.json");
        let scratch_file = entry.path().join("scratch.json");
        let attached_file = entry.path().join("attached.json");
        let other_root = if state_file.exists() {
            let text = fs::read_to_string(&state_file).map_err(|error| {
                format!(
                    "WORKSPACE_ROOT_CONFLICT cannot verify workspace {other} at {}: {error}",
                    state_file.display()
                )
            })?;
            let value = serde_json::from_str::<WorkspaceState>(&text).map_err(|error| {
                format!(
                    "WORKSPACE_ROOT_CONFLICT workspace {other} has a corrupt state file {}: {error}",
                    state_file.display()
                )
            })?;
            canonicalize_lenient(Path::new(&value.root))?
        } else if scratch_file.exists() {
            // An unreadable scratch entry cannot prove ownership; it must not block a replica for
            // another workspace. A readable entry still claims its root and `.tug`.
            let Ok(text) = fs::read_to_string(&scratch_file) else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<ScratchState>(&text) else {
                continue;
            };
            canonicalize_lenient(Path::new(&value.root))?
        } else if attached_file.exists() {
            let text = fs::read_to_string(&attached_file).map_err(|error| {
                format!(
                    "WORKSPACE_ROOT_CONFLICT cannot verify attached workspace {other} at {}: {error}",
                    attached_file.display()
                )
            })?;
            let value = serde_json::from_str::<AttachedState>(&text).map_err(|error| {
                format!(
                    "WORKSPACE_ROOT_CONFLICT attached workspace {other} has a corrupt attached.json {}: {error}",
                    attached_file.display()
                )
            })?;
            canonicalize_lenient(Path::new(&value.root))?
        } else {
            continue;
        };
        let other_tug = tug_dir(&other_root);
        if replica_root == other_root
            || replica_root.starts_with(&other_root)
            || other_root.starts_with(replica_root)
            || replica_root == other_tug
            || replica_root.starts_with(&other_tug)
            || other_tug.starts_with(replica_root)
        {
            return Err(format!(
                "WORKSPACE_ROOT_CONFLICT replica root {} collides with workspace {other} at {}",
                replica_root.display(),
                other_root.display()
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
thread_local! {
    static CLAIM_LOCK_RETRY_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn after_failed_claim_attempt() {
    let hook = CLAIM_LOCK_RETRY_HOOK.with(|cell| cell.borrow_mut().take());
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(test)]
fn set_claim_lock_retry_hook(hook: impl FnOnce() + 'static) {
    CLAIM_LOCK_RETRY_HOOK.with(|cell| *cell.borrow_mut() = Some(Box::new(hook)));
}

#[cfg(test)]
thread_local! {
    static TEST_STATE_ROOT: std::cell::RefCell<Option<PathBuf>> =
        const { std::cell::RefCell::new(None) };
}

/// Test-only per-thread state root. The test harness may reuse a worker thread for several
/// tests, so the guard restores the previous value on drop instead of leaking it.
#[cfg(test)]
pub struct TestStateRootGuard {
    previous: Option<PathBuf>,
}

#[cfg(test)]
impl Drop for TestStateRootGuard {
    fn drop(&mut self) {
        let previous = self.previous.take();
        TEST_STATE_ROOT.with(|cell| {
            *cell.borrow_mut() = previous;
        });
    }
}

#[cfg(test)]
pub fn set_test_state_root(path: PathBuf) -> TestStateRootGuard {
    let previous = TEST_STATE_ROOT.with(|cell| cell.replace(Some(path)));
    TestStateRootGuard { previous }
}

/// The per-thread test override, so code that resolves the installation state root (the handshake)
/// stays inside the test's temporary directory instead of reading a sibling test's or HOME's state.
#[cfg(test)]
pub fn test_state_root() -> Option<PathBuf> {
    TEST_STATE_ROOT.with(|cell| cell.borrow().clone())
}

/// The state root override shared by the workspace and installation identity. Production reads
/// `TUG_AGENT_STATE_DIR`; a test without a per-thread root uses the same process default.
pub fn state_env_root() -> Option<PathBuf> {
    std::env::var_os("TUG_AGENT_STATE_DIR").map(PathBuf::from)
}

pub fn state_root() -> PathBuf {
    #[cfg(test)]
    if let Some(root) = TEST_STATE_ROOT.with(|cell| cell.borrow().clone()) {
        return root;
    }
    if let Some(value) = state_env_root() {
        return value;
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".local/state/tug-agent/workspaces")
}

/// Refresh a workspace from disk after its lease was acquired, so the caller
/// reads the generation and journal under the lease rather than a stale cache.
#[allow(dead_code)]
pub fn reload_workspace(workspace: &mut Workspace) -> Result<(), String> {
    let _lock = registry_lock()?;
    reload_workspace_unlocked(workspace)
}

pub(crate) fn reload_workspace_unlocked(workspace: &mut Workspace) -> Result<(), String> {
    let state_file = workspace.state.join("state.json");
    let manifest_file = workspace.state.join("manifest.json");
    let value: WorkspaceState =
        serde_json::from_str(&fs::read_to_string(&state_file).map_err(io_message)?)
            .map_err(|error| format!("STORE_CORRUPT workspace state is corrupt: {error}"))?;
    if !same_root(&value.root, &workspace.root) {
        return Err(format!(
            "workspace {} is registered at {} not {}",
            workspace.id,
            value.root,
            workspace.root.display()
        ));
    }
    workspace.generation = value.generation;
    workspace.manifest =
        serde_json::from_str(&fs::read_to_string(&manifest_file).map_err(io_message)?)
            .map_err(|error| format!("STORE_CORRUPT workspace manifest is corrupt: {error}"))?;
    workspace.policy_digest = value.policy_digest;
    workspace.origin = value.origin;
    workspace.ownership = value.ownership;
    workspace.policy = value.policy;
    workspace.root_identity = value.root_identity;
    let stale = recovery_for(&workspace.state, &workspace.state.join("lease.lock"));
    workspace.recovery = if stale { Some("applying".into()) } else { None };
    workspace.state_label = if stale { "RECOVERY" } else { "READY" };
    Ok(())
}

/// The workspace state directory that owns a replica state directory. Replica 0's state *is* the
/// workspace state directory; a derived replica lives under `<workspaceState>/replicas/<id>`.
pub fn workspace_state_dir(state: &Path) -> PathBuf {
    let Some(parent) = state.parent() else {
        return state.to_path_buf();
    };
    if parent
        .file_name()
        .map(|name| name == REPLICA_STATE_DIR)
        .unwrap_or(false)
    {
        return parent
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| state.to_path_buf());
    }
    state.to_path_buf()
}

/// A workspace object may be used only while its registration still exists. A removed workspace
/// that is still cached by a session must never write its state directory back into existence.
pub fn assert_registered(workspace: &Workspace) -> Result<(), String> {
    let state_file = workspace.state.join("state.json");
    let text = match fs::read_to_string(&state_file) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err(format!(
                "WORKSPACE_UNMANAGED workspace {} is no longer registered",
                workspace.id
            ))
        }
        Err(error) => return Err(io_message(error)),
    };
    let value: WorkspaceState = serde_json::from_str(&text)
        .map_err(|error| format!("STORE_CORRUPT workspace state is corrupt: {error}"))?;
    if !same_root(&value.root, &workspace.root) {
        return Err(format!(
            "WORKSPACE_UNMANAGED workspace {} is registered at {} not {}",
            workspace.id,
            value.root,
            workspace.root.display()
        ));
    }
    Ok(())
}

/// Inspect a workspace without creating its root, state directory or manifest.
pub fn probe_workspace(id: &str, root_input: &str) -> Result<WorkspaceProbe, String> {
    validate_workspace_id(id)?;
    let _lock = registry_lock()?;
    let root = resolve_root(root_input)?;
    assert_root_unowned(id, &root)?;
    let state = state_root().join(id);
    let state_file = state.join("state.json");
    let manifest_file = state.join("manifest.json");
    if !state_file.exists() {
        return Ok(WorkspaceProbe {
            state: if root.exists() { "UNMANAGED" } else { "ABSENT" },
            root: root.to_string_lossy().to_string(),
            generation: 0,
            manifest_digest: Manifest::empty().digest,
            recovery: false,
        });
    }

    let value: WorkspaceState =
        serde_json::from_str(&fs::read_to_string(&state_file).map_err(io_message)?)
            .map_err(|error| format!("STORE_CORRUPT workspace state is corrupt: {error}"))?;
    if !same_root(&value.root, &root) {
        return Err(format!(
            "workspace {id} is registered at {} not {}",
            value.root,
            root.display()
        ));
    }
    let manifest: Manifest =
        serde_json::from_str(&fs::read_to_string(&manifest_file).map_err(io_message)?)
            .map_err(|error| format!("STORE_CORRUPT workspace manifest is corrupt: {error}"))?;
    // S7: a held journal is a live sync, not a crash. Only a journal with a free claim is RECOVERY.
    let recovery = recovery_for(&state, &state.join("lease.lock"));
    Ok(WorkspaceProbe {
        state: if recovery { "RECOVERY" } else { "READY" },
        root: root.to_string_lossy().to_string(),
        generation: value.generation,
        manifest_digest: manifest.digest,
        recovery,
    })
}

/// Resolve a relative path below a root without following symlinks.
///
/// `allow_missing_leaf` is for a file that will be created; every parent must
/// already exist as a real directory. The final component may be absent.
pub fn safe_join(root: &Path, relative: &str, allow_missing_leaf: bool) -> Result<PathBuf, String> {
    crate::model::validate_path(relative)?;
    let segments: Vec<&str> = relative.split('/').collect();
    let mut current = root.to_path_buf();
    for (index, segment) in segments.iter().enumerate() {
        current.push(segment);
        let is_leaf = index + 1 == segments.len();
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() {
                    return Err(format!("path {relative:?} contains a symlink"));
                }
                if !is_leaf && !metadata.is_dir() {
                    return Err(format!("path {relative:?} has a non-directory parent"));
                }
            }
            Err(error)
                if error.kind() == io::ErrorKind::NotFound && is_leaf && allow_missing_leaf => {}
            Err(error) => {
                return Err(format!(
                    "path {relative:?} is not accessible below the root: {error}"
                ))
            }
        }
    }
    Ok(current)
}

/// Resolve an existing directory below a root and reject symlinks.
pub fn safe_directory(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let path = safe_join(root, relative, false)?;
    let metadata = fs::symlink_metadata(&path)
        .map_err(|error| format!("path {relative:?} is not accessible: {error}"))?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(format!("path {relative:?} is not a directory"));
    }
    Ok(path)
}

/// An error from the mutating workspace open. Most failures keep the protocol code carried by
/// their message; the refusal to adopt over a journal also carries the two paths for a human.
#[derive(Debug)]
pub struct OpenError {
    pub code: &'static str,
    pub message: String,
    pub data: Option<serde_json::Value>,
}

impl OpenError {
    fn with_data(code: &'static str, message: impl Into<String>, data: serde_json::Value) -> Self {
        Self {
            code,
            message: message.into(),
            data: Some(data),
        }
    }
}

impl From<String> for OpenError {
    fn from(message: String) -> Self {
        let mut parts = message.splitn(2, ' ');
        let candidate = parts.next().unwrap_or("INTERNAL").trim_end_matches(':');
        let rest = parts.next().unwrap_or(&message).to_string();
        const CODES: &[&str] = &[
            "WORKSPACE_UNKNOWN",
            "WORKSPACE_BUSY",
            "WORKSPACE_ROOT_CONFLICT",
            "WORKSPACE_UNMANAGED",
            "PLAN_STALE",
            "RECOVERY_REQUIRED",
            "GENERATION_MISMATCH",
            "PATH_UNSAFE",
            "UNSUPPORTED_METADATA",
            "PLAN_MISMATCH",
            "INVALID_REQUEST",
            "DEST_EXISTS",
            "NOT_FOUND",
            "PERMISSION_DENIED",
            "RESOURCE_EXHAUSTED",
            "MANIFEST_MISMATCH",
            "STORE_CORRUPT",
            "WORKSPACE_MANAGED",
            "POLICY_MISMATCH",
            "OWNERSHIP_REQUIRED",
            "NAME_COLLISION",
            "ROOT_MISMATCH",
            "STATE_TOO_OLD",
            "STATE_TOO_NEW",
        ];
        let code = if CODES.contains(&candidate) {
            CODES
                .iter()
                .copied()
                .find(|known| *known == candidate)
                .unwrap_or("INTERNAL")
        } else {
            "INTERNAL"
        };
        Self {
            code,
            message: rest,
            data: None,
        }
    }
}

impl From<&str> for OpenError {
    fn from(message: &str) -> Self {
        Self::from(message.to_string())
    }
}

impl From<io::Error> for OpenError {
    fn from(error: io::Error) -> Self {
        Self::from(io_message(error))
    }
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

pub fn open_workspace(
    id: &str,
    root_input: &str,
    adopt: bool,
    expected_root: Option<&str>,
    expected_manifest: Option<&str>,
    expected_state: Option<&str>,
) -> Result<Workspace, OpenError> {
    validate_workspace_id(id)?;
    let _lock = registry_lock()?;
    let root = resolve_root(root_input)?;
    assert_root_unowned(id, &root)?;
    let state = state_root().join(id);
    if is_attached(&state) {
        return Err(OpenError::with_data(
            "WORKSPACE_ATTACHED",
            format!("workspace {id} is attached; use workspace.attach"),
            serde_json::json!({"workspaceId": id, "root": root}),
        ));
    }
    let state_file = state.join("state.json");
    let manifest_file = state.join("manifest.json");
    let journal_file = state.join("journal.json");

    let expected_matches = |state: &str, manifest_digest: &str, actual_root: &Path| {
        if let Some(expected) = expected_root {
            if expected != actual_root.to_string_lossy() {
                return Err(format!(
                    "PLAN_STALE root changed from {expected} to {}",
                    actual_root.display()
                ));
            }
        }
        if let Some(expected) = expected_state {
            if expected != state {
                return Err(format!(
                    "PLAN_STALE workspace state changed from {expected} to {state}"
                ));
            }
        }
        if let Some(expected) = expected_manifest {
            if expected != manifest_digest {
                return Err("PLAN_STALE base manifest changed since it was approved".into());
            }
        }
        Ok(())
    };
    let exists = root.exists();
    if state_file.exists() {
        let value: WorkspaceState =
            serde_json::from_str(&fs::read_to_string(&state_file).map_err(io_message)?)
                .map_err(|error| format!("STORE_CORRUPT workspace state is corrupt: {error}"))?;
        if !same_root(&value.root, &root) {
            return Err(format!(
                "workspace {id} is registered at {} not {}",
                value.root,
                root.display()
            )
            .into());
        }
        remove_stale_scratch_marker(&state);
        let manifest: Manifest =
            serde_json::from_str(&fs::read_to_string(&manifest_file).map_err(io_message)?)
                .map_err(|error| format!("STORE_CORRUPT workspace manifest is corrupt: {error}"))?;
        // Backfill the legacy manifest into the content-addressed store when all its blobs exist.
        // Failure to backfill is not an error: the next sync republishes it.
        let _ = crate::store::backfill(&state, &manifest);
        let stale_journal = recovery_for(&state, &state.join("lease.lock"));
        if stale_journal {
            let value: serde_json::Value =
                serde_json::from_str(&fs::read_to_string(&journal_file).map_err(io_message)?)
                    .map_err(|error| format!("STORE_CORRUPT journal is corrupt: {error}"))?;
            ensure_journal_schema(&value)?;
        }
        let recovery = if stale_journal {
            Some(fs::read_to_string(&journal_file).map_err(io_message)?)
        } else {
            None
        };
        expected_matches(
            if stale_journal { "RECOVERY" } else { "READY" },
            &manifest.digest,
            &root,
        )?;
        let state_label = if stale_journal { "RECOVERY" } else { "READY" };
        return Ok(Workspace {
            id: id.to_string(),
            root,
            state,
            generation: value.generation,
            manifest,
            recovery,
            state_label,
            policy_digest: value.policy_digest,
            origin: value.origin,
            ownership: value.ownership,
            policy: value.policy,
            root_identity: value.root_identity,
        });
    }

    if exists && !adopt {
        return Err(format!(
            "WORKSPACE_UNMANAGED {} exists and is not managed; pass adopt=true to take it over",
            root.display()
        )
        .into());
    }
    // An adoption must never write state over a journal whose state is gone: the journal is the
    // only record of that transaction. The human moves it aside deliberately and plans again.
    if fs::symlink_metadata(&journal_file).is_ok() {
        return Err(OpenError::with_data(
            "STORE_CORRUPT",
            format!(
                "{} has a journal but no state; move the journal aside deliberately before adopting (see SPEC 7.7)",
                state_file.display()
            ),
            serde_json::json!({
                "statePath": state_file.to_string_lossy(),
                "journalPath": journal_file.to_string_lossy(),
            }),
        ));
    }
    if exists && expected_manifest.is_some() {
        return Err(
            "PLAN_STALE an unmanaged root cannot be approved by a manifest token; adopt explicitly first"
                .into(),
        );
    }
    expected_matches(
        if exists { "UNMANAGED" } else { "ABSENT" },
        &Manifest::empty().digest,
        &root,
    )?;
    ensure_dir(&state)?;
    fs::create_dir_all(&root).map_err(io_message)?;
    set_mode(&root, 0o700)?;

    let manifest = if exists {
        scan_manifest(&root)?
    } else {
        Manifest::empty()
    };
    expected_matches(
        if exists { "UNMANAGED" } else { "ABSENT" },
        &manifest.digest,
        &root,
    )?;
    let origin = if exists {
        Origin::Adopted
    } else {
        Origin::Created
    };
    let root_identity = current_root_identity(&root);
    let value = WorkspaceState {
        root: root.to_string_lossy().to_string(),
        generation: 0,
        manifest_digest: manifest.digest.clone(),
        policy_digest: None,
        origin,
        ownership: None,
        policy: None,
        root_identity,
    };
    // The manifest is published before the state file. A crash between the
    // two leaves an unmanaged root, never a state file without a manifest.
    write_json_atomic(&manifest_file, &manifest)?;
    write_json_atomic(&state_file, &value)?;
    remove_stale_scratch_marker(&state);
    let _ = crate::store::backfill(&state, &manifest);
    Ok(Workspace {
        id: id.to_string(),
        root,
        state,
        generation: 0,
        manifest,
        recovery: None,
        state_label: "READY",
        policy_digest: None,
        origin,
        ownership: None,
        policy: None,
        root_identity,
    })
}

/// Load a workspace snapshot without creating state, a root or a journal.
/// An absent state and an absent root produce the empty-base manifest.
///
/// `adopt_preview` scans an unmanaged root read-only and returns the full M0 manifest with state
/// `UNMANAGED`, so a plan can show what adoption would take over. It never creates a state
/// directory; an apply still requires `adopt=true`.
pub fn preview_workspace(
    id: &str,
    root_input: &str,
    adopt_preview: bool,
) -> Result<Workspace, String> {
    validate_workspace_id(id)?;
    let _lock = registry_lock()?;
    let root = resolve_root(root_input)?;
    assert_root_unowned(id, &root)?;
    let state = state_root().join(id);
    let state_file = state.join("state.json");
    let manifest_file = state.join("manifest.json");
    let journal_file = state.join("journal.json");
    if !state_file.exists() {
        if root.exists() {
            if !adopt_preview {
                return Err(format!(
                    "WORKSPACE_UNMANAGED {} exists and is not managed; apply with adopt=true to take it over",
                    root.display()
                ));
            }
            let manifest = scan_manifest(&root)?;
            return Ok(Workspace {
                id: id.to_string(),
                root: root.clone(),
                state,
                generation: 0,
                manifest,
                recovery: None,
                state_label: "UNMANAGED",
                policy_digest: None,
                origin: Origin::Adopted,
                ownership: None,
                policy: None,
                root_identity: current_root_identity(&root),
            });
        }
        return Ok(Workspace {
            id: id.to_string(),
            root,
            state,
            generation: 0,
            manifest: Manifest::empty(),
            recovery: None,
            state_label: "ABSENT",
            policy_digest: None,
            origin: Origin::Created,
            ownership: None,
            policy: None,
            root_identity: None,
        });
    }
    let value: WorkspaceState =
        serde_json::from_str(&fs::read_to_string(&state_file).map_err(io_message)?)
            .map_err(|error| format!("STORE_CORRUPT workspace state is corrupt: {error}"))?;
    if !same_root(&value.root, &root) {
        return Err(format!(
            "workspace {id} is registered at {} not {}",
            value.root,
            root.display()
        ));
    }
    let manifest: Manifest =
        serde_json::from_str(&fs::read_to_string(&manifest_file).map_err(io_message)?)
            .map_err(|error| format!("STORE_CORRUPT workspace manifest is corrupt: {error}"))?;
    let stale_journal = recovery_for(&state, &state.join("lease.lock"));
    if stale_journal {
        let value: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&journal_file).map_err(io_message)?)
                .map_err(|error| format!("STORE_CORRUPT journal is corrupt: {error}"))?;
        ensure_journal_schema(&value)?;
    }
    let recovery = if stale_journal {
        Some(fs::read_to_string(&journal_file).map_err(io_message)?)
    } else {
        None
    };
    let state_label = if stale_journal { "RECOVERY" } else { "READY" };
    Ok(Workspace {
        id: id.to_string(),
        root,
        state,
        generation: value.generation,
        manifest,
        recovery,
        state_label,
        policy_digest: value.policy_digest,
        origin: value.origin,
        ownership: value.ownership,
        policy: value.policy,
        root_identity: value.root_identity,
    })
}

/// A directory that carries managed markers is a managed workspace even when a stale
/// `scratch.json` is still beside them. The marker check never follows a symlink: a managed state
/// file or journal is enough to keep the directory out of every scratch TTL candidate.
fn has_managed_markers(state: &Path) -> bool {
    for name in ["state.json", "journal.json", "manifest.json"] {
        if fs::symlink_metadata(state.join(name)).is_ok() {
            return true;
        }
    }
    fs::symlink_metadata(state.join("manifests"))
        .map(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
        .unwrap_or(false)
}

/// Drop a leftover scratch marker once a managed `state.json` is durable. Only a regular file is
/// removed; anything else stays, and the sweep's managed-marker check keeps it out of TTL.
fn remove_stale_scratch_marker(state: &Path) {
    let marker = state.join("scratch.json");
    if fs::symlink_metadata(&marker)
        .map(|metadata| metadata.is_file() && !metadata.file_type().is_symlink())
        .unwrap_or(false)
    {
        let _ = fs::remove_file(&marker);
    }
}

/// Register an existing or absent root as an unmanaged scratch workspace. A `scratch.json`
/// bookkeeping entry is created, but no `state.json`, manifest, claim or journal; the root itself
/// is created private if absent. Every unmanaged open also sweeps expired scratch entries (a busy
/// entry is skipped) and refreshes this entry's `lastUsedAt`.
pub fn open_unmanaged(
    id: &str,
    root_input: &str,
    idle_ms: Option<u64>,
) -> Result<Workspace, String> {
    validate_workspace_id(id)?;
    let mut trash = Vec::new();
    let workspace;
    {
        let _lock = registry_lock()?;
        let root = resolve_root(root_input)?;
        assert_root_unowned(id, &root)?;
        let state = state_root().join(id);
        if is_attached(&state) {
            return Err(format!(
                "WORKSPACE_ATTACHED workspace {id} is attached; use workspace.attach"
            ));
        }
        let state_file = state.join("state.json");
        if state_file.exists() {
            // A scratch id may have been created by an old agent/controller as managed state. Convert
            // it once, only for scratch ids, only for the same root, and only while it is idle.
            if !id.starts_with("scratch-") {
                return Err(format!(
                    "WORKSPACE_MANAGED workspace {id} is already managed; refusing to make it unmanaged"
                ));
            }
            let value: WorkspaceState =
                serde_json::from_str(&fs::read_to_string(&state_file).map_err(io_message)?)
                    .map_err(|error| {
                        format!("STORE_CORRUPT workspace state is corrupt: {error}")
                    })?;
            if !same_root(&value.root, &root) {
                return Err(format!(
                    "WORKSPACE_MANAGED scratch workspace {id} is registered at {} not {}",
                    value.root,
                    root.display()
                ));
            }
            let derived_busy = fs::read_dir(state.join(REPLICA_STATE_DIR))
                .map(|entries| {
                    entries.flatten().any(|entry| {
                        let replica = entry.path();
                        journal_exists(&replica) || !claim_is_free(&replica.join("claim.lock"))
                    })
                })
                .unwrap_or(false);
            if journal_exists(&state) || !claim_is_free(&state.join("lease.lock")) || derived_busy {
                return Err(format!(
                    "WORKSPACE_BUSY scratch workspace {id} still has a journal or a held claim"
                ));
            }
            let backup = state.with_file_name(format!("{id}.managed-legacy"));
            if backup.exists() {
                let _ = fs::remove_dir_all(&backup);
            }
            fs::rename(&state, &backup).map_err(io_message)?;
            // A backup directory with state.json would still look like a workspace to the root
            // registry, and its own root would overlap this one. Keep the files, drop the marker.
            let _ = fs::remove_file(backup.join("state.json"));
        }
        let mut created = false;
        match fs::symlink_metadata(&root) {
            Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
            Ok(_) => {
                return Err(format!(
                    "WORKSPACE_ROOT_CONFLICT root {} exists and is not a directory",
                    root.display()
                ))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                fs::create_dir_all(&root).map_err(io_message)?;
                set_mode(&root, 0o700)?;
                created = true;
            }
            Err(error) => return Err(io_message(error)),
        }
        let root_identity = current_root_identity(&root);
        let scratch_file = state.join("scratch.json");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_millis() as u64)
            .unwrap_or(0);
        let mut scratch = if scratch_file.exists() {
            let value: ScratchState =
                serde_json::from_str(&fs::read_to_string(&scratch_file).map_err(io_message)?)
                    .map_err(|error| format!("STORE_CORRUPT scratch state is corrupt: {error}"))?;
            if !same_root(&value.root, &root) {
                return Err(format!(
                    "WORKSPACE_ROOT_CONFLICT scratch workspace {id} is registered at {} not {}",
                    value.root,
                    root.display()
                ));
            }
            value
        } else {
            ensure_dir(&state)?;
            ScratchState {
                root: root.to_string_lossy().to_string(),
                created_at: now,
                installation_id: None,
                origin: if created {
                    Origin::Created
                } else {
                    Origin::Adopted
                },
                root_identity,
                last_used_at: Some(now),
            }
        };
        // A legacy entry loads as adopted; its next open records the current identity without
        // upgrading ownership.
        if scratch.root_identity.is_none() {
            scratch.root_identity = root_identity;
        }
        scratch.last_used_at = Some(now);
        write_json_atomic(&scratch_file, &scratch)?;
        // Opportunistic TTL sweep of other scratch entries. The caller's entry is skipped: its
        // `lastUsedAt` was just refreshed and it must not expire under its own open.
        if let Ok(paths) = sweep_scratch_locked(
            &state_root(),
            now,
            idle_ms.unwrap_or(DEFAULT_SCRATCH_IDLE_MS),
            Some(id),
        ) {
            trash.extend(paths);
        } else {
            eprintln!("tug-agent: opportunistic scratch sweep failed; continuing the open");
        }
        workspace = Workspace {
            id: id.to_string(),
            root,
            state,
            generation: 0,
            manifest: Manifest::empty(),
            recovery: None,
            state_label: "UNMANAGED",
            policy_digest: None,
            origin: scratch.origin,
            ownership: None,
            policy: None,
            root_identity: scratch.root_identity,
        };
    }
    for path in trash {
        remove_scratch_trash(&path);
    }
    Ok(workspace)
}

/// Register or re-open an attached source tree. `register:false` is the model-reachable path: it
/// requires `attached.json`, compares the root path and identity, and never writes the
/// registration. `register:true` is CLI-only: it reserves the root under the registry lock, writes
/// `attached.json` once, and re-accepts an unverifiable identity only with the consent digest.
pub fn attach_workspace(
    id: &str,
    root_input: &str,
    register: bool,
    accept_digest: Option<&str>,
    expected_roots: Option<&BTreeMap<String, String>>,
) -> Result<Workspace, OpenError> {
    validate_workspace_id(id)?;
    let workspace;
    {
        let _lock = registry_lock()?;
        let state = state_root().join(id);
        verify_attached_roots(&state, expected_roots)?;
        if register {
            let root = resolve_root(root_input)?;
            assert_root_unowned(id, &root)?;
            if state.join("state.json").exists() {
                return Err(OpenError::with_data(
                    "WORKSPACE_ROOT_CONFLICT",
                    format!("workspace id {id} is already managed"),
                    serde_json::json!({"kind": "managed", "workspaceId": id}),
                ));
            }
            if state.join("scratch.json").exists() {
                return Err(OpenError::with_data(
                    "WORKSPACE_ROOT_CONFLICT",
                    format!("workspace id {id} is already scratch"),
                    serde_json::json!({"kind": "scratch", "workspaceId": id}),
                ));
            }
            let metadata = match fs::symlink_metadata(&root) {
                Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => metadata,
                Ok(_) => {
                    return Err(OpenError::with_data(
                        "ROOT_MISMATCH",
                        format!("the attached root {} is not a directory", root.display()),
                        serde_json::json!({
                            "root": root,
                            "reason": "replaced",
                            "reaccept": false,
                        }),
                    ))
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    return Err(OpenError::with_data(
                        "ROOT_MISMATCH",
                        format!("the attached root {} does not exist", root.display()),
                        serde_json::json!({
                            "root": root,
                            "reason": "missing",
                            "reaccept": false,
                        }),
                    ))
                }
                Err(error) => return Err(error.into()),
            };
            let current = RootIdentity {
                dev: {
                    use std::os::unix::fs::MetadataExt;
                    metadata.dev()
                },
                ino: {
                    use std::os::unix::fs::MetadataExt;
                    metadata.ino()
                },
                birth_ns: crate::stat::birth_ns(&metadata),
            };
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_millis() as u64)
                .unwrap_or(0);
            let existing = read_attached(&state)?;
            let mut attached = match existing {
                Some(mut attached) => {
                    if !same_root(&attached.root, &root) {
                        return Err(OpenError::with_data(
                            "ROOT_MISMATCH",
                            format!(
                                "attached workspace {id} is registered at {} not {}",
                                attached.root,
                                root.display()
                            ),
                            serde_json::json!({
                                "workspaceId": id,
                                "root": root,
                                "registered": attached.root,
                                "reason": "replaced",
                                "reaccept": false,
                            }),
                        ));
                    }
                    if let Some(expected) = attached.root_identity {
                        match expected.compare(&current) {
                            RootComparison::Same => {}
                            RootComparison::Renumbered => {
                                attached.root_identity = Some(current);
                            }
                            RootComparison::Unverifiable | RootComparison::Replaced => {
                                let reason = if matches!(
                                    expected.compare(&current),
                                    RootComparison::Unverifiable
                                ) {
                                    "unverifiable"
                                } else {
                                    "replaced"
                                };
                                let digest =
                                    root_consent_digest(&state, &root, Some(&expected), &current);
                                let accepted =
                                    accept_digest.map(|value| value == digest).unwrap_or(false);
                                if !accepted {
                                    return Err(OpenError::with_data(
                                        "ROOT_MISMATCH",
                                        format!(
                                            "the attached root identity is {reason}; re-accept with consent digest {digest}"
                                        ),
                                        serde_json::json!({
                                            "workspaceId": id,
                                            "root": root,
                                            "reason": reason,
                                            "reaccept": true,
                                            "consentDigest": digest,
                                            "expected": expected,
                                            "actual": current,
                                        }),
                                    ));
                                }
                                attached.root_identity = Some(current);
                            }
                        }
                    } else {
                        attached.root_identity = Some(current);
                    }
                    attached
                }
                None => AttachedState {
                    version: 1,
                    kind: "attached".into(),
                    root: root.to_string_lossy().to_string(),
                    root_identity: Some(current),
                    attached_at: now,
                    installation_id: crate::identity::installation_id().ok(),
                },
            };
            attached.root = root.to_string_lossy().to_string();
            write_attached(&state, &attached)?;
            let opened = crate::fsat::Root::open(&root).map_err(|error| {
                OpenError::with_data(
                    "ROOT_MISMATCH",
                    format!(
                        "cannot open the attached root {}: {}",
                        root.display(),
                        error.message
                    ),
                    error
                        .data
                        .clone()
                        .unwrap_or_else(|| serde_json::json!({"root": root})),
                )
            })?;
            replay_pending_if_exclusive(&state, &opened)?;
            workspace = attached_workspace(id, root, state, attached);
        } else {
            let Some(attached) = read_attached(&state)? else {
                return Err(OpenError::with_data(
                    "WORKSPACE_UNKNOWN",
                    format!("workspace {id} is not attached; run `tug attach add` on the node"),
                    serde_json::json!({"workspaceId": id}),
                ));
            };
            let root = PathBuf::from(&attached.root);
            if !same_root(&attached.root, &resolve_root(root_input)?) {
                return Err(OpenError::with_data(
                    "ROOT_MISMATCH",
                    format!(
                        "attached workspace {id} is registered at {} not {}",
                        attached.root, root_input
                    ),
                    serde_json::json!({
                        "workspaceId": id,
                        "root": root_input,
                        "registered": attached.root,
                        "reason": "replaced",
                        "reaccept": false,
                    }),
                ));
            }
            let opened = match crate::fsat::Root::open_checked(
                &root,
                &state,
                attached.root_identity.as_ref(),
            ) {
                Ok(root) => root,
                Err(error) => {
                    return Err(OpenError::with_data(
                        "ROOT_MISMATCH",
                        error.message,
                        error.data,
                    ))
                }
            };
            replay_pending_if_exclusive(&state, &opened)?;
            workspace = attached_workspace(id, root, state, attached);
        }
    }
    Ok(workspace)
}

/// Register or re-accept one named secondary root of an existing attachment. The primary root
/// must still compare `Same`/`Renumbered`; only this root is written. Every live exec or transfer
/// on the attachment holds `attach.lock` shared, so a busy attachment is `WORKSPACE_BUSY`.
pub fn attach_secondary_root(
    id: &str,
    name: &str,
    root_input: &str,
    accept_digest: Option<&str>,
) -> Result<AttachedState, OpenError> {
    validate_workspace_id(id)?;
    validate_root_name(name)?;
    let base_state = state_root().join(id);
    let secondary_state = attached_root_state(&base_state, name);
    let secondary_id = format!("{id}@{name}");
    {
        let _lock = registry_lock()?;
        let Some(primary) = read_attached(&base_state)? else {
            return Err(OpenError::with_data(
                "WORKSPACE_UNKNOWN",
                format!("attachment {id} is not registered; run `tug attach add` first"),
                serde_json::json!({"workspaceId": id, "rootName": name}),
            ));
        };
        // The new root is confirmed alone, but a replaced primary would make the attachment
        // itself unsafe. Refuse without re-accepting or rewriting the primary.
        if let Err(error) = crate::fsat::Root::open_checked(
            Path::new(&primary.root),
            &base_state,
            primary.root_identity.as_ref(),
        ) {
            return Err(OpenError::with_data(
                "ROOT_MISMATCH",
                error.message,
                error.data,
            ));
        }
        let _attach_lock = match crate::fsat::acquire_attach_exclusive(&base_state) {
            Ok(Some(lock)) => lock,
            Ok(None) => {
                return Err(OpenError::with_data(
                    "WORKSPACE_BUSY",
                    "an attached exec or transfer is running",
                    serde_json::json!({"holders": [{
                        "replicaId": 0,
                        "lock": attach_lock_path(&base_state),
                    }]}),
                ))
            }
            Err(error) => {
                return Err(OpenError::with_data(
                    error.code,
                    error.message,
                    error.data.unwrap_or_else(|| serde_json::json!({})),
                ))
            }
        };
        let root = resolve_root(root_input)?;
        assert_root_unowned(&secondary_id, &root)?;
        let metadata = match fs::symlink_metadata(&root) {
            Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => metadata,
            Ok(_) => {
                return Err(OpenError::with_data(
                    "ROOT_MISMATCH",
                    format!("the attached root {} is not a directory", root.display()),
                    serde_json::json!({"rootName": name, "root": root, "reason": "replaced", "reaccept": false}),
                ))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Err(OpenError::with_data(
                    "ROOT_MISMATCH",
                    format!("the attached root {} does not exist", root.display()),
                    serde_json::json!({"rootName": name, "root": root, "reason": "missing", "reaccept": false}),
                ))
            }
            Err(error) => return Err(error.into()),
        };
        let current = RootIdentity {
            dev: {
                use std::os::unix::fs::MetadataExt;
                metadata.dev()
            },
            ino: {
                use std::os::unix::fs::MetadataExt;
                metadata.ino()
            },
            birth_ns: crate::stat::birth_ns(&metadata),
        };
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_millis() as u64)
            .unwrap_or(0);
        let existing = read_attached_root(&secondary_state)?;
        let state = match existing {
            Some(mut state) => {
                if !same_root(&state.root, &root) {
                    return Err(OpenError::with_data(
                        "ROOT_MISMATCH",
                        format!(
                            "attached root {id}@{name} is registered at {} not {}",
                            state.root,
                            root.display()
                        ),
                        serde_json::json!({
                            "rootName": name,
                            "root": root,
                            "registered": state.root,
                            "reason": "replaced",
                            "reaccept": false,
                        }),
                    ));
                }
                if let Some(expected) = state.root_identity {
                    match expected.compare(&current) {
                        RootComparison::Same => {}
                        RootComparison::Renumbered => state.root_identity = Some(current),
                        RootComparison::Unverifiable | RootComparison::Replaced => {
                            let reason = if matches!(
                                expected.compare(&current),
                                RootComparison::Unverifiable
                            ) {
                                "unverifiable"
                            } else {
                                "replaced"
                            };
                            let digest = root_consent_digest(
                                &secondary_state,
                                &root,
                                Some(&expected),
                                &current,
                            );
                            let accepted =
                                accept_digest.map(|value| value == digest).unwrap_or(false);
                            if !accepted {
                                return Err(OpenError::with_data(
                                    "ROOT_MISMATCH",
                                    format!(
                                        "attached root {id}@{name} is {reason}; re-accept with consent digest {digest}"
                                    ),
                                    serde_json::json!({
                                        "rootName": name,
                                        "root": root,
                                        "reason": reason,
                                        "reaccept": true,
                                        "consentDigest": digest,
                                        "expected": expected,
                                        "actual": current,
                                    }),
                                ));
                            }
                            state.root_identity = Some(current);
                        }
                    }
                } else {
                    state.root_identity = Some(current);
                }
                state
            }
            None => AttachedState {
                version: 1,
                kind: "attached-root".into(),
                root: root.to_string_lossy().to_string(),
                root_identity: Some(current),
                attached_at: now,
                installation_id: crate::identity::installation_id().ok(),
            },
        };
        write_attached(&secondary_state, &state)?;
        Ok(state)
    }
}

/// Remove one secondary root registration. The root itself is never touched. The attachment's
/// exclusive `attach.lock` covers every root, so no live operation can be using it.
pub fn remove_secondary_root(
    id: &str,
    name: &str,
    dry_run: bool,
) -> Result<serde_json::Value, OpenError> {
    validate_workspace_id(id)?;
    validate_root_name(name)?;
    let base_state = state_root().join(id);
    let secondary_state = attached_root_state(&base_state, name);
    let _lock = registry_lock()?;
    let Some(_primary) = read_attached(&base_state)? else {
        return Err(OpenError::with_data(
            "WORKSPACE_UNKNOWN",
            format!("attachment {id} is not registered"),
            serde_json::json!({"workspaceId": id, "rootName": name}),
        ));
    };
    let lock = match crate::fsat::acquire_attach_exclusive(&base_state) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            return Err(OpenError::with_data(
                "WORKSPACE_BUSY",
                "an attached exec or transfer is running",
                serde_json::json!({"holders": [{
                    "replicaId": 0,
                    "lock": attach_lock_path(&base_state),
                }]}),
            ))
        }
        Err(error) => return Err(OpenError::from(error.message)),
    };
    let state = read_attached_root(&secondary_state)?;
    let Some(state) = state else {
        drop(lock);
        return Ok(serde_json::json!({
            "workspaceId": id,
            "rootName": name,
            "dryRun": dry_run,
            "removed": false,
            "reason": "unknown",
        }));
    };
    if dry_run {
        drop(lock);
        return Ok(serde_json::json!({
            "workspaceId": id,
            "rootName": name,
            "root": state.root,
            "dryRun": true,
            "removed": false,
            "rootKept": true,
            "stateDir": secondary_state,
        }));
    }
    // Replay a crashed upload against this root before its registration disappears.
    if let Ok(root) = crate::fsat::Root::open_checked(
        Path::new(&state.root),
        &base_state,
        state.root_identity.as_ref(),
    ) {
        replay_pending_locked_root(&base_state, &root, Some(name))?;
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0);
    let tombstone = secondary_state.with_file_name(format!(".remove-{}@{name}@{stamp}", id));
    fs::rename(&secondary_state, &tombstone).map_err(|error| {
        OpenError::from(format!(
            "INTERNAL could not stage attached root {id}@{name}: {error}"
        ))
    })?;
    drop(lock);
    fs::remove_dir_all(&tombstone).map_err(|error| {
        OpenError::from(format!(
            "INTERNAL staged attached root {id}@{name} remains at {}: {error}",
            tombstone.display()
        ))
    })?;
    Ok(serde_json::json!({
        "workspaceId": id,
        "rootName": name,
        "root": state.root,
        "dryRun": false,
        "removed": true,
        "rootKept": true,
        "stateDir": secondary_state,
    }))
}

fn attached_workspace(
    id: &str,
    root: PathBuf,
    state: PathBuf,
    attached: AttachedState,
) -> Workspace {
    Workspace {
        id: id.to_string(),
        root,
        state,
        generation: 0,
        manifest: Manifest::empty(),
        recovery: None,
        state_label: "ATTACHED",
        policy_digest: None,
        origin: Origin::Adopted,
        ownership: None,
        policy: None,
        root_identity: attached.root_identity,
    }
}

/// Replay `pending/*.json` only while no live attached operation holds `attach.lock`. The
/// exclusive lock is held for the duration of the replay, so a live upload's temp is never
/// unlinked by a concurrent `workspace.open`. Journal file names include the session's owner key.
fn replay_pending_if_exclusive(state: &Path, root: &crate::fsat::Root) -> Result<(), OpenError> {
    let lock = match crate::fsat::acquire_attach_exclusive(state) {
        Ok(Some(lock)) => lock,
        Ok(None) => return Ok(()),
        Err(error) => {
            return Err(OpenError::with_data(
                "INTERNAL",
                format!("cannot lock the attached journal: {}", error.message),
                serde_json::json!({}),
            ))
        }
    };
    let result = replay_pending(state, root, None);
    if result.is_err() {
        drop(lock);
        return result;
    }
    // Every secondary root has its own registration and identity. A broken child is skipped:
    // its pending temp stays for the repair that registers it again.
    for (name, attached) in attached_roots(state).unwrap_or_default() {
        if let Ok(root) = crate::fsat::Root::open_checked(
            Path::new(&attached.root),
            state,
            attached.root_identity.as_ref(),
        ) {
            let result = replay_pending(state, &root, Some(&name));
            if result.is_err() {
                drop(lock);
                return result;
            }
        }
    }
    drop(lock);
    result
}

/// Replay while the caller already holds `attach.lock` exclusively.
pub fn replay_pending_locked(state: &Path, root: &crate::fsat::Root) -> Result<(), String> {
    replay_pending(state, root, None).map_err(|error| error.message)
}

pub fn replay_pending_locked_root(
    state: &Path,
    root: &crate::fsat::Root,
    root_name: Option<&str>,
) -> Result<(), String> {
    replay_pending(state, root, root_name).map_err(|error| error.message)
}

/// Remove our own temp file when its name and recorded inode still match. The check runs before
/// any target existence test, so a crash before an overwrite or between link and unlink cannot
/// leave the temp behind.
fn replay_pending(
    state: &Path,
    root: &crate::fsat::Root,
    root_name: Option<&str>,
) -> Result<(), OpenError> {
    let directory = pending_dir(state);
    let entries = match fs::read_dir(&directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(pending) = serde_json::from_str::<PendingWrite>(&text) else {
            let _ = fs::remove_file(&path);
            continue;
        };
        if pending.root.as_deref() != root_name {
            continue;
        }
        let Some(temp) = pending.temp.as_deref() else {
            let _ = fs::remove_file(&path);
            continue;
        };
        let Some(ino) = pending.ino else {
            let _ = fs::remove_file(&path);
            continue;
        };
        let parent = if pending.parent.is_empty() {
            root.file.try_clone().map_err(|error| error.to_string())
        } else {
            crate::fsat::open_directory(root, &pending.parent).map_err(|error| error.message)
        };
        let Ok(parent) = parent else {
            let _ = fs::remove_file(&path);
            continue;
        };
        if let Ok(stat) = crate::fsat::stat_leaf(&parent, temp) {
            let matches = stat.st_ino == ino
                && pending
                    .dev
                    .map(|dev| crate::fsat::device_number(stat.st_dev) == dev)
                    .unwrap_or(true);
            if matches {
                let _ = crate::fsat::unlink(&parent, temp);
            }
        }
        let _ = fs::remove_file(&path);
    }
    Ok(())
}

fn real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
        .unwrap_or(false)
}

/// Remove one collected scratch trash path without following a symlink. Directories are removed
/// recursively; a file or symlink is unlinked itself.
fn remove_scratch_trash(path: &Path) {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return;
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        let _ = fs::remove_file(path);
    } else {
        let _ = fs::remove_dir_all(path);
    }
}

/// A crashed removal or TTL sweep leaves `.remove-<id>@<stamp>` under the state base. It is already
/// staged for deletion; read its root from `scratch.json`/`state.json`, collect the root's
/// `<root>.tug/trash` entries, and collect the staged state itself. Deletion happens after the
/// registry lock is released by the caller.
fn collect_scratch_leftovers(base: &Path, trash: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(base) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with(".remove-") {
            continue;
        }
        let state = entry.path();
        if state.join("attached.json").exists() {
            // An attached tombstone never owns or deletes a root. Only the state directory goes.
            trash.push(state);
            continue;
        }
        let root = ["scratch.json", "state.json"].iter().find_map(|marker| {
            let text = fs::read_to_string(state.join(marker)).ok()?;
            let value: serde_json::Value = serde_json::from_str(&text).ok()?;
            value
                .get("root")
                .and_then(serde_json::Value::as_str)
                .filter(|root| Path::new(root).is_absolute())
                .map(PathBuf::from)
        });
        if let Some(root) = root {
            let tug = tug_dir(&root);
            if real_dir(&tug) {
                let root_trash = tug.join("trash");
                if real_dir(&root_trash) {
                    if let Ok(children) = fs::read_dir(&root_trash) {
                        for child in children.flatten() {
                            trash.push(child.path());
                        }
                    }
                }
            }
        }
        trash.push(state);
    }
}

/// Stage every expired scratch entry under the registry lock. The caller holds `.registry.lock`.
/// A busy entry (a running job or transfer) is skipped. The root is deleted only with
/// `origin:created`, a recorded birth time and a `Same`/`Renumbered` identity; an adopted or
/// weak-identity root is kept while its entry is unregistered.
fn sweep_scratch_locked(
    base: &Path,
    now: u64,
    idle_ms: u64,
    skip_id: Option<&str>,
) -> Result<Vec<PathBuf>, String> {
    let mut trash = Vec::new();
    collect_scratch_leftovers(base, &mut trash);
    let Ok(entries) = fs::read_dir(base) else {
        return Ok(trash);
    };
    for entry in entries.flatten() {
        let id = entry.file_name().to_string_lossy().to_string();
        if skip_id == Some(id.as_str())
            || is_internal_state_name(&id)
            || !entry.path().is_dir()
            || !entry.path().join("scratch.json").exists()
            || entry.path().join("attached.json").exists()
            || has_managed_markers(&entry.path())
        {
            continue;
        }
        let state = entry.path();
        let Ok(text) = fs::read_to_string(state.join("scratch.json")) else {
            continue;
        };
        let Ok(scratch) = serde_json::from_str::<ScratchState>(&text) else {
            continue;
        };
        let last_used = scratch.last_used_at.unwrap_or(scratch.created_at);
        if now.saturating_sub(last_used) < idle_ms {
            continue;
        }
        let root = PathBuf::from(&scratch.root);
        if assert_tug_dir_safe(&root).is_err() {
            continue;
        }
        let lock = match acquire_scratch_exclusive(&state) {
            Ok(Some(lock)) => lock,
            Ok(None) => continue,
            Err(error) => {
                eprintln!("tug-agent: could not lock expired scratch {id}: {error}; continuing");
                continue;
            }
        };
        // Re-read under the lock: a concurrent open may have refreshed the entry or removed it.
        let Ok(text) = fs::read_to_string(state.join("scratch.json")) else {
            drop(lock);
            continue;
        };
        let Ok(scratch) = serde_json::from_str::<ScratchState>(&text) else {
            drop(lock);
            continue;
        };
        let last_used = scratch.last_used_at.unwrap_or(scratch.created_at);
        if now.saturating_sub(last_used) < idle_ms {
            drop(lock);
            continue;
        }
        let delete_root = scratch.origin == Origin::Created
            && scratch.root_identity.is_some_and(|identity| {
                identity.birth_ns.is_some()
                    && current_root_identity(&root).is_some_and(|current| {
                        matches!(
                            identity.compare(&current),
                            RootComparison::Same | RootComparison::Renumbered
                        )
                    })
            });
        let stamp = scratch_stamp();
        let mut moves = Vec::new();
        let mut root_trash = None;
        if delete_root {
            let trash_dir = tug_dir(&root).join("trash");
            match ensure_dir(&trash_dir) {
                Ok(()) => {
                    let destination = trash_dir.join(format!("{id}-{stamp}"));
                    moves.push((root.clone(), destination.clone()));
                    root_trash = Some(destination);
                }
                Err(error) => eprintln!(
                    "tug-agent: could not prepare scratch trash {}: {error}; keeping the root",
                    trash_dir.display()
                ),
            }
        }
        let state_trash = base.join(format!(".remove-{id}@{stamp}"));
        moves.push((state.clone(), state_trash.clone()));
        match rename_all_or_rollback(&moves) {
            Ok(()) => {
                if let Some(path) = root_trash {
                    trash.push(path);
                }
                trash.push(state_trash);
            }
            Err(error) => eprintln!("tug-agent: could not expire scratch {id}: {error}"),
        }
        drop(lock);
    }
    Ok(trash)
}

fn scratch_stamp() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    format!("{nanos:x}-{:x}", std::process::id())
}

/// Load a derived replica for a read-only preview. Never creates a root, state directory,
/// manifest or journal. A stale journal is RECOVERY; a held journal is a live sync and does not
/// block reading the last committed manifest.
pub fn preview_replica(id: &str, root_input: &str, replica_id: u64) -> Result<Replica, String> {
    if replica_id == 0 {
        return Err("INVALID_REQUEST preview_replica requires a derived replica id".into());
    }
    validate_workspace_id(id)?;
    let _lock = registry_lock()?;
    let root = resolve_root(root_input)?;
    assert_root_unowned(id, &root)?;
    let state = state_root().join(id);
    let state_dir = replica_state(&state, replica_id);
    if !state_dir.exists() {
        return Err(format!(
            "REPLICA_UNKNOWN replica {replica_id} does not exist for workspace {id}"
        ));
    }
    let replica = Replica::load(id, replica_id, replica_root(&root, replica_id), state_dir)?;
    if recovery_for(&replica.state, &replica.claim_lock()) {
        let value = read_journal(&replica.state)?
            .ok_or_else(|| format!("RECOVERY_REQUIRED replica {replica_id} has a stale journal"))?;
        ensure_journal_schema(&value)?;
        return Err(format!(
            "RECOVERY_REQUIRED replica {replica_id} has a stale journal; run tug recover"
        ));
    }
    Ok(replica)
}

/// Take an exclusive claim lock. `flock` is released by the kernel when the process dies.
/// Replica 0's lock is `lease.lock`, the admin/recovery lock; it and a replica claim contend on the
/// same primitive.
///
/// A momentary shared probe (`claim_is_free`) can collide with this exclusive attempt. That is not
/// a held claim; retry briefly while the probe still says free, exactly like `pool::acquire_existing`.
pub fn acquire_claim_lock(lock_path: &Path) -> Result<File, String> {
    if let Some(parent) = lock_path.parent() {
        ensure_dir(parent)?;
    }
    for attempt in 0..5 {
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock_path)
            .map_err(io_message)?;
        let _ = set_mode(lock_path, 0o600);
        let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if result == 0 {
            return Ok(file);
        }
        if attempt == 4 || !claim_is_free(lock_path) {
            return Err("claim is held".into());
        }
        #[cfg(test)]
        after_failed_claim_attempt();
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    Err("claim is held".into())
}

/// Take a shared claim lock for a transfer or artifact read. A shared holder excludes an exclusive
/// claim (sync, exec, recovery) and is excluded by one; `None` means an exclusive holder exists.
/// The lock belongs to the file description and is held until it is dropped.
///
/// This never creates a state directory: a missing parent means the replica is not registered, so
/// the caller's registration check must run first.
pub fn acquire_claim_shared(lock_path: &Path) -> Result<Option<File>, String> {
    let Some(parent) = lock_path.parent() else {
        return Ok(None);
    };
    if !parent.is_dir() {
        return Ok(None);
    }
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(lock_path)
        .map_err(io_message)?;
    let _ = set_mode(lock_path, 0o600);
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) };
    if result == 0 {
        return Ok(Some(file));
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(libc::EWOULDBLOCK) {
        Ok(None)
    } else {
        Err(io_message(error))
    }
}

pub fn write_json_atomic<T: Serialize>(file: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(io_message)?;
    }
    let temporary = file.with_extension(format!("tmp{}", std::process::id()));
    let text = serde_json::to_string_pretty(value).map_err(|error| error.to_string())?;
    let mut handle = File::create(&temporary).map_err(io_message)?;
    handle.write_all(text.as_bytes()).map_err(io_message)?;
    handle.sync_all().map_err(io_message)?;
    set_mode(&temporary, 0o600)?;
    fs::rename(&temporary, file).map_err(io_message)?;
    if let Some(parent) = file.parent() {
        if let Ok(directory) = File::open(parent) {
            let _ = directory.sync_all();
        }
    }
    Ok(())
}

pub fn read_journal(state: &Path) -> Result<Option<serde_json::Value>, String> {
    let file = state.join("journal.json");
    if !file.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(&file).map_err(io_message)?;
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|error| format!("STORE_CORRUPT journal is corrupt: {error}"))
}

pub fn write_journal(state: &Path, value: &serde_json::Value) -> Result<(), String> {
    write_json_atomic(&state.join("journal.json"), value)
}

pub fn clear_journal(state: &Path) -> Result<(), String> {
    let file = state.join("journal.json");
    if file.exists() {
        fs::remove_file(&file).map_err(io_message)?;
    }
    Ok(())
}

fn scan_manifest(root: &Path) -> Result<Manifest, String> {
    let mut entries = Vec::new();
    walk(root, "", &mut entries)?;
    Manifest::from_entries(entries)
}

fn walk(root: &Path, relative: &str, entries: &mut Vec<Entry>) -> Result<(), String> {
    let directory = if relative.is_empty() {
        root.to_path_buf()
    } else {
        root.join(relative)
    };
    let mut children: Vec<_> = fs::read_dir(&directory)
        .map_err(io_message)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(io_message)?;
    children.sort_by_key(|entry| entry.file_name());
    for child in children {
        let name = child.file_name().to_string_lossy().to_string();
        let child_relative = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        let metadata = fs::symlink_metadata(child.path()).map_err(io_message)?;
        if metadata.file_type().is_symlink() {
            let target = fs::read_link(child.path()).map_err(io_message)?;
            entries.push(Entry {
                path: child_relative,
                kind: "symlink".into(),
                mode: "0777".into(),
                size: 0,
                mtime_ms: 0,
                digest: None,
                link: Some(target.to_string_lossy().to_string()),
            });
        } else if metadata.is_dir() {
            entries.push(Entry {
                path: child_relative.clone(),
                kind: "dir".into(),
                mode: format!("{:04o}", metadata.permissions().mode() & 0o777),
                size: 0,
                mtime_ms: mtime_ms(&metadata),
                digest: None,
                link: None,
            });
            walk(root, &child_relative, entries)?;
        } else if metadata.is_file() {
            entries.push(Entry {
                path: child_relative,
                kind: "file".into(),
                mode: format!("{:04o}", metadata.permissions().mode() & 0o777),
                size: metadata.len(),
                mtime_ms: mtime_ms(&metadata),
                digest: None,
                link: None,
            });
        }
    }
    Ok(())
}

pub fn mtime_ms(metadata: &fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0)
}

fn ensure_dir(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path).map_err(io_message)?;
    set_mode(path, STATE_DIR_MODE)
}

fn set_mode(path: &Path, mode: u32) -> Result<(), String> {
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(io_message)
}

fn io_message(error: io::Error) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_state(name: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "tug-agent-workspace-{}-{}",
            name,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        base
    }

    #[test]
    fn root_path_matches_a_symlinked_spelling() {
        let base = temp_state("root-alias");
        let real = base.join("real");
        fs::create_dir_all(&real).unwrap();
        let alias = base.join("alias");
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        assert!(
            super::root_path_matches(&alias.to_string_lossy(), &real),
            "the stored alias spelling names the real root"
        );
        assert!(
            super::root_path_matches(&real.to_string_lossy(), &alias),
            "the comparison is symmetric"
        );
    }

    #[test]
    fn root_identity_compare_cases() {
        let base = RootIdentity {
            dev: 10,
            ino: 20,
            birth_ns: Some(30),
        };
        assert_eq!(
            base.compare(&RootIdentity {
                dev: 10,
                ino: 20,
                birth_ns: Some(30)
            }),
            RootComparison::Same
        );
        assert_eq!(
            base.compare(&RootIdentity {
                dev: 10,
                ino: 20,
                birth_ns: None
            }),
            RootComparison::Same,
            "a missing current birth time is not evidence of a replacement"
        );
        assert_eq!(
            RootIdentity {
                birth_ns: None,
                ..base
            }
            .compare(&base),
            RootComparison::Same,
            "an unrecorded birth time falls back to dev and ino"
        );
        assert_eq!(
            base.compare(&RootIdentity {
                dev: 11,
                ino: 20,
                birth_ns: Some(30)
            }),
            RootComparison::Renumbered,
            "same inode and birth on a new device is a reboot/remount"
        );
        assert_eq!(
            base.compare(&RootIdentity {
                dev: 10,
                ino: 20,
                birth_ns: Some(31)
            }),
            RootComparison::Replaced,
            "a different birth time is decisive even with the same dev/ino"
        );
        assert_eq!(
            RootIdentity {
                birth_ns: None,
                ..base
            }
            .compare(&RootIdentity {
                dev: 11,
                ino: 20,
                birth_ns: None
            }),
            RootComparison::Unverifiable,
            "no birth time and a different device cannot be proven"
        );
        assert_eq!(
            RootIdentity {
                birth_ns: None,
                ..base
            }
            .compare(&RootIdentity {
                dev: 10,
                ino: 21,
                birth_ns: None
            }),
            RootComparison::Unverifiable,
            "no birth time and a different inode cannot be proven"
        );
    }

    #[test]
    fn scratch_ttl_skips_directories_with_managed_markers() {
        let base = temp_state("ttl-managed-markers");
        let root = base.join("shared-root");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("precious.txt"), "keep").unwrap();
        let identity = current_root_identity(&root);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let markers = [
            "state.json",
            "journal.json",
            "manifest.json",
            "manifests",
            "attached.json",
        ];
        let mut states = Vec::new();
        for (index, marker) in markers.iter().enumerate() {
            let state = base.join(format!("managed-{index}"));
            fs::create_dir_all(&state).unwrap();
            write_json_atomic(
                &state.join("scratch.json"),
                &ScratchState {
                    root: root.to_string_lossy().to_string(),
                    created_at: 0,
                    installation_id: None,
                    origin: Origin::Created,
                    root_identity: identity,
                    last_used_at: Some(0),
                },
            )
            .unwrap();
            if *marker == "manifests" {
                fs::create_dir_all(state.join(marker)).unwrap();
            } else {
                fs::write(state.join(marker), "{}").unwrap();
            }
            states.push(state);
        }
        let trash = sweep_scratch_locked(&base, now, 1, None).unwrap();
        assert!(trash.is_empty(), "{trash:?}");
        for (state, marker) in states.iter().zip(markers.iter()) {
            assert!(
                state.exists(),
                "the sweep deleted a state directory with {marker}"
            );
        }
        assert!(root.join("precious.txt").exists());
    }

    #[test]
    fn a_managed_open_removes_a_stale_scratch_marker_once_state_is_durable() {
        let base = temp_state("adopt-marker");
        let _guard = set_test_state_root(base.clone());
        let root = base.join("root");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("file.txt"), "data").unwrap();
        let root_text = root.to_string_lossy().to_string();
        let _ = open_unmanaged("ws-marker", &root_text, None).unwrap();
        let state = base.join("ws-marker");
        assert!(state.join("scratch.json").exists());
        let adopted = open_workspace("ws-marker", &root_text, true, None, None, None).unwrap();
        assert_eq!(adopted.state_label, "READY");
        assert!(state.join("state.json").exists());
        assert!(
            !state.join("scratch.json").exists(),
            "adoption left a stale scratch marker"
        );

        // A managed open also cleans a marker left behind by an earlier build or a crash.
        write_json_atomic(
            &state.join("scratch.json"),
            &ScratchState {
                root: root_text.clone(),
                created_at: 1,
                installation_id: None,
                origin: Origin::Adopted,
                root_identity: current_root_identity(&root),
                last_used_at: Some(1),
            },
        )
        .unwrap();
        assert!(state.join("scratch.json").exists());
        let _ = open_workspace("ws-marker", &root_text, false, None, None, None).unwrap();
        assert!(
            !state.join("scratch.json").exists(),
            "a managed reopen left a stale scratch marker"
        );
    }

    #[test]
    fn an_unmanaged_open_collects_crashed_remove_leftovers() {
        let base = temp_state("scratch-leftovers");
        let _guard = set_test_state_root(base.clone());
        let old_root = base.join("old-root");
        fs::create_dir_all(old_root.join("data")).unwrap();
        let root_trash = old_root.with_file_name("old-root.tug").join("trash");
        fs::create_dir_all(root_trash.join("old-eviction")).unwrap();
        fs::write(root_trash.join("old-eviction/payload"), "x").unwrap();
        let tombstone = base.join(".remove-old@123");
        fs::create_dir_all(&tombstone).unwrap();
        fs::write(
            tombstone.join("state.json"),
            format!(r#"{{"root":"{}"}}"#, old_root.to_string_lossy()),
        )
        .unwrap();

        let new_root = base.join("new-root");
        open_unmanaged("scratch-new", &new_root.to_string_lossy(), Some(1)).unwrap();
        assert!(!tombstone.exists(), "the crashed state tombstone survived");
        assert!(
            !root_trash.join("old-eviction").exists(),
            "the crashed remove's root trash survived"
        );
        assert!(
            old_root.join("data").exists(),
            "leftover collection deleted the live root"
        );
        assert!(new_root.exists());
    }

    #[test]
    fn journal_liveness_depends_on_the_claim_lock() {
        let state = temp_state("liveness");
        fs::write(state.join("journal.json"), "{\"phase\":\"planned\"}").unwrap();
        let lock = state.join("lease.lock");
        assert!(recovery_for(&state, &lock));
        let held = acquire_claim_lock(&lock).unwrap();
        assert!(!recovery_for(&state, &lock));
        drop(held);
        assert!(recovery_for(&state, &lock));
    }

    #[test]
    fn a_missing_claim_lock_is_free() {
        let state = temp_state("missing-lock");
        assert!(claim_is_free(&state.join("lease.lock")));
    }

    #[test]
    fn acquire_claim_lock_retries_a_shared_probe() {
        let state = temp_state("claim-retry-shared");
        let lock = state.join("lease.lock");
        let holder = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock)
            .unwrap();
        let result = unsafe { libc::flock(holder.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) };
        assert_eq!(result, 0, "the test could not take a shared probe");
        // The hook runs after the first exclusive attempt failed while `claim_is_free` still
        // reported a probe: releasing it here proves the retry, not a timing delay.
        set_claim_lock_retry_hook(move || drop(holder));
        let acquired = acquire_claim_lock(&lock).unwrap();
        drop(acquired);
    }

    #[test]
    fn acquire_claim_lock_does_not_wait_for_an_exclusive_holder() {
        let state = temp_state("claim-exclusive-holder");
        let lock = state.join("lease.lock");
        let held = acquire_claim_lock(&lock).unwrap();
        let started = std::time::Instant::now();
        let error = acquire_claim_lock(&lock).unwrap_err();
        assert!(error.contains("claim is held"), "{error}");
        assert!(
            started.elapsed() < std::time::Duration::from_millis(200),
            "an exclusive holder must fail without waiting out the retry budget"
        );
        drop(held);
    }
}
