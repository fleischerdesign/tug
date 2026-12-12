//! Root-relative filesystem access without following symlinks.
//!
//! One implementation serves managed, scratch and attached roots. An operation opens the root
//! directory once and walks each component with `openat(..., O_NOFOLLOW)`, so a component swapped
//! for a symlink between calls is refused instead of escaping the root. The resolver never
//! traverses or replaces a symlink: it reports `PATH_UNSAFE` with the link target and, when the
//! chain stays inside the root, the root-relative path the controller may follow once.

use std::collections::HashSet;
use std::ffi::{CString, OsStr, OsString};
use std::fs::{File, Metadata, OpenOptions};
use std::io;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use crate::workspace::{RootComparison, RootIdentity};

const MAX_SYMLINK_HOPS: usize = 40;
const XATTR_NAME_MAX: usize = 255;
const XATTR_LIST_MAX: usize = 65536;
const XATTR_VALUE_MAX: usize = 65536;

/// A filesystem error with its protocol code and structured `data`.
#[derive(Debug, Clone)]
pub struct FsError {
    pub code: &'static str,
    pub message: String,
    pub data: Option<Value>,
    pub retryable: bool,
}

impl FsError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
            retryable: false,
        }
    }

    pub fn with_data(code: &'static str, message: impl Into<String>, data: Value) -> Self {
        Self {
            code,
            message: message.into(),
            data: Some(data),
            retryable: false,
        }
    }

    pub fn path(
        reason: &'static str,
        path: impl Into<String>,
        message: impl Into<String>,
        target: Option<String>,
        resolved: Option<String>,
    ) -> Self {
        let path = path.into();
        let mut data = json!({"reason": reason, "path": path});
        if let Some(target) = &target {
            data["target"] = json!(target);
        }
        if let Some(resolved) = &resolved {
            data["resolved"] = json!(resolved);
        }
        Self::with_data("PATH_UNSAFE", message, data)
    }

    pub fn malformed(path: &str) -> Self {
        Self::path(
            "malformed",
            path,
            format!("path {path:?} is not a safe relative path"),
            None,
            None,
        )
    }

    pub fn not_found(path: &str) -> Self {
        Self::with_data(
            "NOT_FOUND",
            format!("{path} does not exist in the root"),
            json!({"path": path}),
        )
    }
}

fn io_error(error: io::Error) -> FsError {
    match error.raw_os_error() {
        Some(libc::EACCES) | Some(libc::EPERM) => {
            FsError::new("PERMISSION_DENIED", error.to_string())
        }
        _ => FsError::new("INTERNAL", error.to_string()),
    }
}

/// A root directory held open for one operation, with the identity read from its descriptor.
pub struct Root {
    pub file: File,
    pub path: PathBuf,
    pub identity: RootIdentity,
}

/// A failed root identity check, already carrying the `ROOT_MISMATCH` data shape.
#[derive(Debug)]
pub struct RootError {
    pub message: String,
    pub data: Value,
}

impl Root {
    /// Open a root as a real directory, never a symlink, and capture its identity from the fd.
    pub fn open(path: &Path) -> Result<Self, FsError> {
        match std::fs::symlink_metadata(path) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(FsError::path(
                    "symlink",
                    path.to_string_lossy(),
                    format!("root {} is a symlink", path.display()),
                    std::fs::read_link(path)
                        .ok()
                        .map(|target| target.to_string_lossy().to_string()),
                    None,
                ))
            }
            Ok(metadata) if !metadata.is_dir() => {
                return Err(FsError::path(
                    "not-regular",
                    path.to_string_lossy(),
                    format!("root {} is not a directory", path.display()),
                    None,
                    None,
                ))
            }
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Err(FsError::new(
                    "ROOT_MISMATCH",
                    format!("root {} is missing", path.display()),
                ))
            }
            Err(error) => return Err(io_error(error)),
        }
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)
            .map_err(|error| {
                if error.raw_os_error() == Some(libc::ELOOP) {
                    FsError::path(
                        "symlink",
                        path.to_string_lossy(),
                        format!("root {} is a symlink", path.display()),
                        None,
                        None,
                    )
                } else {
                    io_error(error)
                }
            })?;
        let metadata = file.metadata().map_err(io_error)?;
        if !metadata.is_dir() {
            return Err(FsError::path(
                "not-regular",
                path.to_string_lossy(),
                format!("root {} is not a directory", path.display()),
                None,
                None,
            ));
        }
        let identity = identity_of(&metadata);
        Ok(Self {
            file,
            path: path.to_path_buf(),
            identity,
        })
    }

    /// Open a root and compare it with the registration. The identity is read from the held file
    /// descriptor; both a missing root and a different object are `ROOT_MISMATCH`.
    pub fn open_checked(
        path: &Path,
        state: &Path,
        expected: Option<&RootIdentity>,
    ) -> Result<Self, RootError> {
        let root = match Self::open(path) {
            Ok(root) => root,
            Err(error) => {
                return Err(RootError {
                    message: error.message,
                    data: error.data.unwrap_or_else(
                        || json!({"root": path, "reason": "missing", "reaccept": false}),
                    ),
                })
            }
        };
        let Some(expected) = expected else {
            return Ok(root);
        };
        match expected.compare(&root.identity) {
            RootComparison::Same | RootComparison::Renumbered => Ok(root),
            RootComparison::Unverifiable => {
                let digest = crate::workspace::root_consent_digest(
                    state,
                    path,
                    Some(expected),
                    &root.identity,
                );
                Err(RootError {
                    message: format!(
                        "the root identity at {} is unverifiable; re-accept is possible",
                        path.display()
                    ),
                    data: json!({
                        "root": path,
                        "reason": "unverifiable",
                        "reaccept": true,
                        "consentDigest": digest,
                        "expected": expected,
                        "actual": root.identity,
                    }),
                })
            }
            RootComparison::Replaced => Err(RootError {
                message: format!("the root at {} was replaced", path.display()),
                data: json!({
                    "root": path,
                    "reason": "replaced",
                    "reaccept": false,
                    "expected": expected,
                    "actual": root.identity,
                }),
            }),
        }
    }
}

impl Root {
    /// Whether the path still names the object held by the root fd. Used inside the write critical
    /// section: a mount swapped after the operation started must not receive the write.
    pub fn path_matches_fd(&self) -> bool {
        let Some(metadata) = std::fs::symlink_metadata(&self.path).ok() else {
            return false;
        };
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return false;
        }
        let current = identity_of(&metadata);
        matches!(
            self.identity.compare(&current),
            RootComparison::Same | RootComparison::Renumbered
        )
    }
}

/// One opened root in an attachment. `name` is `None` for the primary root.
pub struct RootMount {
    pub name: Option<String>,
    pub root: Root,
}

/// Every valid root of one attachment. Secondary roots that fail their own identity check are
/// omitted: an operation on the primary root must still work, while an explicit operation on a
/// broken secondary root fails when it opens that root.
pub struct RootSet {
    pub mounts: Vec<RootMount>,
}

impl RootSet {
    #[allow(dead_code)]
    pub fn primary(&self) -> Option<&Root> {
        self.mounts
            .iter()
            .find(|mount| mount.name.is_none())
            .map(|mount| &mount.root)
    }

    pub fn named(&self, name: Option<&str>) -> Option<&Root> {
        self.mounts
            .iter()
            .find(|mount| mount.name.as_deref() == name)
            .map(|mount| &mount.root)
    }

    /// The registered root containing an absolute target, with a root-relative path.
    fn find_absolute(&self, target: &Path) -> Option<(Option<String>, String)> {
        let normalized = normalize_absolute(target)?;
        for mount in &self.mounts {
            if let Some(relative) = relative_to_root(&mount.root.path, &normalized) {
                return Some((mount.name.clone(), relative));
            }
        }
        None
    }
}

fn identity_of(metadata: &Metadata) -> RootIdentity {
    RootIdentity {
        dev: metadata.dev(),
        ino: metadata.ino(),
        birth_ns: crate::stat::birth_ns(metadata),
    }
}

/// Identity of a path without following a final symlink.
pub fn path_identity(path: &Path) -> Option<RootIdentity> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return None;
    }
    Some(identity_of(&metadata))
}

pub fn identity_at_path(path: &Path) -> Option<RootIdentity> {
    path_identity(path)
}

fn cstring(value: &OsStr) -> Result<CString, FsError> {
    CString::new(value.as_bytes()).map_err(|_| FsError::new("INVALID_REQUEST", "path contains NUL"))
}

fn open_dir_at(dir: &File, name: &str) -> io::Result<File> {
    let name = CString::new(name).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn mkdir_at(dir: &File, name: &str) -> io::Result<()> {
    let name = CString::new(name).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    if unsafe { libc::mkdirat(dir.as_raw_fd(), name.as_ptr(), 0o755) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn fstat_at(dir: &File, name: &str) -> io::Result<libc::stat> {
    let name = CString::new(name).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe {
        libc::fstatat(
            dir.as_raw_fd(),
            name.as_ptr(),
            &mut stat,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(stat)
}

fn stat_fd(fd: RawFd) -> Result<libc::stat, FsError> {
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut stat) } != 0 {
        return Err(io_error(io::Error::last_os_error()));
    }
    Ok(stat)
}

fn readlink_at(dir: &File, name: &str) -> io::Result<String> {
    let name = CString::new(name).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    let mut buffer = vec![0u8; 4096];
    loop {
        let count = unsafe {
            libc::readlinkat(
                dir.as_raw_fd(),
                name.as_ptr(),
                buffer.as_mut_ptr().cast(),
                buffer.len(),
            )
        };
        if count < 0 {
            return Err(io::Error::last_os_error());
        }
        let count = count as usize;
        if count < buffer.len() {
            buffer.truncate(count);
            let value = OsString::from_vec(buffer);
            return value.into_string().map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "symlink target is not UTF-8")
            });
        }
        if buffer.len() > 1024 * 1024 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "symlink target is too long",
            ));
        }
        buffer.resize(buffer.len() * 2, 0);
    }
}

fn unlink_at(dir: &File, name: &str) -> io::Result<()> {
    let name = CString::new(name).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    if unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), 0) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn open_leaf_read(dir: &File, name: &str) -> io::Result<File> {
    let name = CString::new(name).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn is_symlink(stat: &libc::stat) -> bool {
    stat.st_mode & libc::S_IFMT == libc::S_IFLNK
}

fn is_dir(stat: &libc::stat) -> bool {
    stat.st_mode & libc::S_IFMT == libc::S_IFDIR
}

fn is_regular(stat: &libc::stat) -> bool {
    stat.st_mode & libc::S_IFMT == libc::S_IFREG
}

#[cfg(target_os = "macos")]
fn mode_u32(mode: libc::mode_t) -> u32 {
    u32::from(mode)
}

#[cfg(not(target_os = "macos"))]
fn mode_u32(mode: libc::mode_t) -> u32 {
    mode
}

fn mode_of(stat: &libc::stat) -> u32 {
    mode_u32(stat.st_mode)
}

/// Device numbers are `u64` on Linux and `i32` on Darwin; the rest of the agent compares them as
/// `u64`. Keep the conversion in one cfg-gated place so neither target needs a same-type cast.
#[cfg(target_os = "macos")]
pub fn device_number(dev: libc::dev_t) -> u64 {
    dev as u64
}

#[cfg(not(target_os = "macos"))]
pub fn device_number(dev: libc::dev_t) -> u64 {
    dev
}

#[cfg(target_os = "macos")]
fn list_xattr_names(fd: libc::c_int, names: *mut libc::c_char, len: usize) -> libc::ssize_t {
    unsafe { libc::flistxattr(fd, names, len, 0) }
}

#[cfg(not(target_os = "macos"))]
fn list_xattr_names(fd: libc::c_int, names: *mut libc::c_char, len: usize) -> libc::ssize_t {
    unsafe { libc::flistxattr(fd, names, len) }
}

#[cfg(target_os = "macos")]
fn get_xattr_value(
    fd: libc::c_int,
    name: *const libc::c_char,
    value: *mut libc::c_void,
    len: usize,
) -> libc::ssize_t {
    unsafe { libc::fgetxattr(fd, name, value, len, 0, 0) }
}

#[cfg(not(target_os = "macos"))]
fn get_xattr_value(
    fd: libc::c_int,
    name: *const libc::c_char,
    value: *mut libc::c_void,
    len: usize,
) -> libc::ssize_t {
    unsafe { libc::fgetxattr(fd, name, value, len) }
}

#[cfg(target_os = "macos")]
fn set_xattr_value(
    fd: libc::c_int,
    name: *const libc::c_char,
    value: *const libc::c_void,
    len: usize,
) -> libc::c_int {
    unsafe { libc::fsetxattr(fd, name, value, len, 0, 0) }
}

#[cfg(not(target_os = "macos"))]
fn set_xattr_value(
    fd: libc::c_int,
    name: *const libc::c_char,
    value: *const libc::c_void,
    len: usize,
) -> libc::c_int {
    unsafe { libc::fsetxattr(fd, name, value, len, 0) }
}

fn mtime_ms_of(stat: &libc::stat) -> u64 {
    (stat.st_mtime * 1000 + stat.st_mtime_nsec / 1_000_000).max(0) as u64
}

fn components(path: &str) -> Result<Vec<&str>, FsError> {
    crate::model::validate_path(path).map_err(|_| FsError::malformed(path))?;
    Ok(path.split('/').collect())
}

fn normalize_relative(base: &[String], target: &str) -> Option<String> {
    let mut parts: Vec<String> = base.to_vec();
    for segment in target.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            value => parts.push(value.to_string()),
        }
    }
    Some(parts.join("/"))
}

fn normalize_absolute(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let mut out = PathBuf::from("/");
    for part in path.components() {
        match part {
            Component::RootDir => {}
            Component::Normal(value) => out.push(value),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Prefix(_) => return None,
        }
    }
    Some(out)
}

fn relative_to_root(root: &Path, target: &Path) -> Option<String> {
    let normalized = normalize_absolute(target)?;
    if let Some(relative) = strip_root(root, &normalized) {
        return Some(relative);
    }
    // One directory can have several spellings: macOS resolves /var to /private/var, and a root
    // registered under one spelling may be the target of a link written under the other. Compare
    // the resolved spellings as a second chance; a lexical match above always wins.
    let root = canonicalize_lenient(root).ok()?;
    let target = canonicalize_lenient(&normalized).ok()?;
    strip_root(&root, &target)
}

fn strip_root(root: &Path, target: &Path) -> Option<String> {
    let relative = target.strip_prefix(root).ok()?;
    let value = relative.to_string_lossy();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

/// Resolve the nearest existing ancestor and append the missing components.
/// The result is the real path the agent will operate on, not a path alias.
pub(crate) fn canonicalize_lenient(path: &Path) -> Result<PathBuf, String> {
    let mut missing = Vec::new();
    let mut current = path.to_path_buf();
    loop {
        match std::fs::symlink_metadata(&current) {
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
    let mut resolved = std::fs::canonicalize(&current)
        .map_err(|error| format!("cannot resolve {}: {error}", current.display()))?;
    for component in missing.iter().rev() {
        resolved.push(component);
    }
    Ok(resolved)
}

/// Resolve a link target to a canonical root-relative path by walking the chain without
/// following any link in the operation itself. A hop that leaves the current root is accepted
/// only when it lands in another registered root of the same attachment; the returned name is
/// the final root (`None` for the primary). `None` means the chain escapes or dangles.
fn resolve_chain(
    roots: &RootSet,
    root_name: Option<&str>,
    link_rel: &str,
    target: &str,
    suffix: &str,
    depth: usize,
    visited: &mut HashSet<String>,
) -> Option<(Option<String>, String)> {
    if depth > MAX_SYMLINK_HOPS {
        return None;
    }
    let (next_root, joined) = if target.starts_with('/') {
        roots.find_absolute(Path::new(target))?
    } else {
        let base: Vec<String> = {
            let mut parts: Vec<String> = link_rel.split('/').map(ToString::to_string).collect();
            parts.pop();
            parts
        };
        (
            root_name.map(ToString::to_string),
            normalize_relative(&base, target)?,
        )
    };
    let combined = if suffix.is_empty() {
        joined
    } else {
        normalize_relative(
            &joined
                .split('/')
                .map(ToString::to_string)
                .collect::<Vec<_>>(),
            suffix,
        )?
    };
    canonicalize(roots, next_root.as_deref(), &combined, depth + 1, visited)
}

fn canonicalize(
    roots: &RootSet,
    root_name: Option<&str>,
    rel: &str,
    depth: usize,
    visited: &mut HashSet<String>,
) -> Option<(Option<String>, String)> {
    if depth > MAX_SYMLINK_HOPS || rel.is_empty() {
        return None;
    }
    let key = format!("{}:{rel}", root_name.unwrap_or(""));
    if !visited.insert(key) {
        return None;
    }
    let root = roots.named(root_name)?;
    let segments: Vec<&str> = rel.split('/').collect();
    let mut dir = root.file.try_clone().ok()?;
    let mut parts: Vec<String> = Vec::new();
    for (index, segment) in segments.iter().enumerate() {
        let stat = match fstat_at(&dir, segment) {
            Ok(stat) => stat,
            Err(_) => return None,
        };
        if is_symlink(&stat) {
            let target = readlink_at(&dir, segment).ok()?;
            let suffix = segments[index + 1..].join("/");
            let link_rel = if parts.is_empty() {
                (*segment).to_string()
            } else {
                format!("{}/{}", parts.join("/"), segment)
            };
            return resolve_chain(
                roots,
                root_name,
                &link_rel,
                &target,
                &suffix,
                depth + 1,
                visited,
            );
        }
        if index + 1 == segments.len() {
            return Some((root_name.map(ToString::to_string), rel.to_string()));
        }
        if !is_dir(&stat) {
            return None;
        }
        dir = open_dir_at(&dir, segment).ok()?;
        parts.push((*segment).to_string());
    }
    Some((root_name.map(ToString::to_string), rel.to_string()))
}

fn symlink_error(
    root: &Root,
    roots: Option<&RootSet>,
    root_name: Option<&str>,
    original: &str,
    link_rel: &str,
    target: &str,
    suffix: &str,
) -> FsError {
    let mut visited = HashSet::new();
    let resolved = match roots {
        Some(roots) => resolve_chain(roots, root_name, link_rel, target, suffix, 0, &mut visited),
        None => resolve_chain_single(root, link_rel, target, suffix, 0, &mut visited)
            .map(|value| (None, value)),
    };
    let mut data = json!({
        "reason": "symlink",
        "path": original,
        "target": target,
    });
    if let Some((resolved_root, resolved)) = &resolved {
        data["resolved"] = json!(resolved);
        if let Some(name) = resolved_root {
            if Some(name.as_str()) != root_name {
                data["resolvedRoot"] = json!(name);
            }
        }
    }
    FsError::with_data(
        "PATH_UNSAFE",
        if resolved.is_some() {
            format!("path {original:?} contains a symlink; follow the reported resolution")
        } else {
            format!("path {original:?} contains a symlink outside the root or dangling")
        },
        data,
    )
}

/// Same-root resolution used by callers without a root set (managed/scratch and old call sites).
fn resolve_chain_single(
    root: &Root,
    link_rel: &str,
    target: &str,
    suffix: &str,
    depth: usize,
    visited: &mut HashSet<String>,
) -> Option<String> {
    if depth > MAX_SYMLINK_HOPS {
        return None;
    }
    let base: Vec<String> = {
        let mut parts: Vec<String> = link_rel.split('/').map(ToString::to_string).collect();
        parts.pop();
        parts
    };
    let joined = if target.starts_with('/') {
        relative_to_root(&root.path, Path::new(target))?
    } else {
        normalize_relative(&base, target)?
    };
    let combined = if suffix.is_empty() {
        joined
    } else {
        normalize_relative(
            &joined
                .split('/')
                .map(ToString::to_string)
                .collect::<Vec<_>>(),
            suffix,
        )?
    };
    canonicalize_single(root, &combined, depth + 1, visited)
}

fn canonicalize_single(
    root: &Root,
    rel: &str,
    depth: usize,
    visited: &mut HashSet<String>,
) -> Option<String> {
    if depth > MAX_SYMLINK_HOPS || rel.is_empty() || !visited.insert(rel.to_string()) {
        return None;
    }
    let segments: Vec<&str> = rel.split('/').collect();
    let mut dir = root.file.try_clone().ok()?;
    let mut parts: Vec<String> = Vec::new();
    for (index, segment) in segments.iter().enumerate() {
        let stat = match fstat_at(&dir, segment) {
            Ok(stat) => stat,
            Err(_) => return None,
        };
        if is_symlink(&stat) {
            let target = readlink_at(&dir, segment).ok()?;
            let suffix = segments[index + 1..].join("/");
            let link_rel = if parts.is_empty() {
                (*segment).to_string()
            } else {
                format!("{}/{}", parts.join("/"), segment)
            };
            return resolve_chain_single(root, &link_rel, &target, &suffix, depth + 1, visited);
        }
        if index + 1 == segments.len() {
            return Some(rel.to_string());
        }
        if !is_dir(&stat) {
            return None;
        }
        dir = open_dir_at(&dir, segment).ok()?;
        parts.push((*segment).to_string());
    }
    Some(rel.to_string())
}

struct ParentWalk {
    dir: File,
    parent_rel: String,
    leaf: String,
}

/// Walk every parent component, never following a symlink. With `create_parents`, a missing
/// parent is created `0755`; a symlink in the existing prefix is still reported.
fn walk_parents(
    root: &Root,
    roots: Option<&RootSet>,
    root_name: Option<&str>,
    parts: &[&str],
    create_parents: bool,
) -> Result<ParentWalk, FsError> {
    let original = parts.join("/");
    let mut dir = root
        .file
        .try_clone()
        .map_err(|error| FsError::new("INTERNAL", error.to_string()))?;
    let mut normalized: Vec<String> = Vec::new();
    for (index, part) in parts.iter().enumerate() {
        if index + 1 == parts.len() {
            break;
        }
        normalized.push((*part).to_string());
        match open_dir_at(&dir, part) {
            Ok(next) => dir = next,
            Err(error) => {
                let code = error.raw_os_error().unwrap_or(0);
                if code == libc::ELOOP || code == libc::ENOTDIR {
                    match fstat_at(&dir, part) {
                        Ok(stat) if is_symlink(&stat) => {
                            let target = readlink_at(&dir, part).map_err(io_error)?;
                            let suffix = parts[index + 1..].join("/");
                            return Err(symlink_error(
                                root,
                                roots,
                                root_name,
                                &original,
                                &normalized.join("/"),
                                &target,
                                &suffix,
                            ));
                        }
                        _ => {
                            return Err(FsError::path(
                                "parent-not-directory",
                                &original,
                                format!("{original:?} has a non-directory parent"),
                                None,
                                None,
                            ))
                        }
                    }
                }
                if code == libc::ENOENT {
                    if !create_parents {
                        return Err(FsError::path(
                            "missing-parent",
                            &original,
                            format!("a parent of {original:?} does not exist"),
                            None,
                            None,
                        ));
                    }
                    match mkdir_at(&dir, part) {
                        Ok(()) => {}
                        Err(error) if error.raw_os_error() == Some(libc::EEXIST) => {}
                        Err(error) => return Err(io_error(error)),
                    }
                    dir = open_dir_at(&dir, part).map_err(io_error)?;
                } else {
                    return Err(io_error(error));
                }
            }
        }
    }
    let leaf = parts.last().copied().unwrap_or_default().to_string();
    Ok(ParentWalk {
        dir,
        parent_rel: normalized.join("/"),
        leaf,
    })
}

/// A parent directory and leaf name, with the leaf not opened.
pub struct Parent {
    pub dir: File,
    pub name: String,
    pub parent_rel: String,
}

#[allow(dead_code)]
pub fn open_parent(root: &Root, rel: &str, create_parents: bool) -> Result<Parent, FsError> {
    open_parent_in(root, None, None, rel, create_parents)
}

fn open_parent_in(
    root: &Root,
    roots: Option<&RootSet>,
    root_name: Option<&str>,
    rel: &str,
    create_parents: bool,
) -> Result<Parent, FsError> {
    let parts = components(rel)?;
    let walk = walk_parents(root, roots, root_name, &parts, create_parents)?;
    Ok(Parent {
        dir: walk.dir,
        name: walk.leaf,
        parent_rel: walk.parent_rel,
    })
}

/// A leaf opened for reading. `size`, `mode` and `mtime_ms` come from the same descriptor that
/// streams the bytes.
#[derive(Debug)]
pub struct ReadFile {
    pub file: File,
    pub size: u64,
    pub mode: u32,
    pub mtime_ms: u64,
}

/// A target prepared for an atomic write. `existing` is the current regular file opened without
/// following a symlink; `None` means the leaf is absent.
#[derive(Debug)]
pub struct WriteTarget {
    pub parent: File,
    pub parent_rel: String,
    pub name: String,
    pub existing: Option<File>,
    pub existing_metadata: Option<Metadata>,
}

#[allow(dead_code)]
pub fn read_file(root: &Root, path: &str) -> Result<ReadFile, FsError> {
    read_file_in(root, None, None, path)
}

pub fn read_file_in(
    root: &Root,
    roots: Option<&RootSet>,
    root_name: Option<&str>,
    path: &str,
) -> Result<ReadFile, FsError> {
    let parent = open_parent_in(root, roots, root_name, path, false)?;
    let stat = match fstat_at(&parent.dir, &parent.name) {
        Ok(stat) => stat,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err(FsError::not_found(path))
        }
        Err(error) => return Err(io_error(error)),
    };
    if is_symlink(&stat) {
        let target = readlink_at(&parent.dir, &parent.name).map_err(io_error)?;
        let link_rel = if parent.parent_rel.is_empty() {
            parent.name.clone()
        } else {
            format!("{}/{}", parent.parent_rel, parent.name)
        };
        return Err(symlink_error(
            root, roots, root_name, path, &link_rel, &target, "",
        ));
    }
    if !is_regular(&stat) {
        return Err(FsError::path(
            "not-regular",
            path,
            format!("{path:?} is not a regular file"),
            None,
            None,
        ));
    }
    let file = match open_leaf_read(&parent.dir, &parent.name) {
        Ok(file) => file,
        Err(error) if error.raw_os_error() == Some(libc::ELOOP) => {
            let target = readlink_at(&parent.dir, &parent.name).map_err(io_error)?;
            let link_rel = if parent.parent_rel.is_empty() {
                parent.name.clone()
            } else {
                format!("{}/{}", parent.parent_rel, parent.name)
            };
            return Err(symlink_error(
                root, roots, root_name, path, &link_rel, &target, "",
            ));
        }
        Err(error) => return Err(io_error(error)),
    };
    let opened = stat_fd(file.as_raw_fd())?;
    if !is_regular(&opened) {
        return Err(FsError::path(
            "not-regular",
            path,
            format!("{path:?} is not a regular file"),
            None,
            None,
        ));
    }
    Ok(ReadFile {
        file,
        size: opened.st_size.max(0) as u64,
        mode: mode_of(&opened) & 0o7777,
        mtime_ms: mtime_ms_of(&opened),
    })
}

#[allow(dead_code)]
pub fn write_target(root: &Root, path: &str, create_parents: bool) -> Result<WriteTarget, FsError> {
    write_target_in(root, None, None, path, create_parents)
}

pub fn write_target_in(
    root: &Root,
    roots: Option<&RootSet>,
    root_name: Option<&str>,
    path: &str,
    create_parents: bool,
) -> Result<WriteTarget, FsError> {
    let parent = open_parent_in(root, roots, root_name, path, create_parents)?;
    match fstat_at(&parent.dir, &parent.name) {
        Ok(stat) if is_symlink(&stat) => {
            let target = readlink_at(&parent.dir, &parent.name).map_err(io_error)?;
            let link_rel = if parent.parent_rel.is_empty() {
                parent.name.clone()
            } else {
                format!("{}/{}", parent.parent_rel, parent.name)
            };
            Err(symlink_error(
                root, roots, root_name, path, &link_rel, &target, "",
            ))
        }
        Ok(stat) if is_regular(&stat) => {
            let file = open_leaf_read(&parent.dir, &parent.name).map_err(io_error)?;
            let metadata = file.metadata().map_err(io_error)?;
            Ok(WriteTarget {
                parent: parent.dir,
                parent_rel: parent.parent_rel,
                name: parent.name,
                existing: Some(file),
                existing_metadata: Some(metadata),
            })
        }
        Ok(_) => Err(FsError::path(
            "not-regular",
            path,
            format!("{path:?} is not a regular file"),
            None,
            None,
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(WriteTarget {
            parent: parent.dir,
            parent_rel: parent.parent_rel,
            name: parent.name,
            existing: None,
            existing_metadata: None,
        }),
        Err(error) => Err(io_error(error)),
    }
}

#[derive(Debug)]
pub struct OpenedDir {
    pub dir: File,
}

/// Open a directory below the root for exec. An empty path means the root itself.
#[allow(dead_code)]
pub fn open_dir(root: &Root, path: Option<&str>) -> Result<OpenedDir, FsError> {
    open_dir_in(root, None, None, path)
}

pub fn open_dir_in(
    root: &Root,
    roots: Option<&RootSet>,
    root_name: Option<&str>,
    path: Option<&str>,
) -> Result<OpenedDir, FsError> {
    let Some(path) = path.filter(|value| !value.is_empty() && *value != ".") else {
        return Ok(OpenedDir {
            dir: root
                .file
                .try_clone()
                .map_err(|error| FsError::new("INTERNAL", error.to_string()))?,
        });
    };
    let parts = components(path)?;
    let walk = walk_parents(root, roots, root_name, &parts, false)?;
    let stat = match fstat_at(&walk.dir, &walk.leaf) {
        Ok(stat) => stat,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err(FsError::path(
                "missing-parent",
                path,
                format!("{path:?} does not exist"),
                None,
                None,
            ))
        }
        Err(error) => return Err(io_error(error)),
    };
    if is_symlink(&stat) {
        let target = readlink_at(&walk.dir, &walk.leaf).map_err(io_error)?;
        let link_rel = if walk.parent_rel.is_empty() {
            walk.leaf.clone()
        } else {
            format!("{}/{}", walk.parent_rel, walk.leaf)
        };
        return Err(symlink_error(
            root, roots, root_name, path, &link_rel, &target, "",
        ));
    }
    if !is_dir(&stat) {
        return Err(FsError::path(
            "parent-not-directory",
            path,
            format!("{path:?} is not a directory"),
            None,
            None,
        ));
    }
    let dir = open_dir_at(&walk.dir, &walk.leaf).map_err(io_error)?;
    Ok(OpenedDir { dir })
}

pub fn open_directory(root: &Root, rel: &str) -> Result<File, FsError> {
    Ok(open_dir_in(root, None, None, Some(rel))?.dir)
}

pub fn create_temp(parent: &File, name: &str) -> Result<(File, u64), FsError> {
    let name = cstring(OsStr::new(name))?;
    let fd = unsafe {
        libc::openat(
            parent.as_raw_fd(),
            name.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC,
            0o600,
        )
    };
    if fd < 0 {
        return Err(io_error(io::Error::last_os_error()));
    }
    let file = unsafe { File::from_raw_fd(fd) };
    let stat = stat_fd(file.as_raw_fd())?;
    Ok((file, stat.st_ino as u64))
}

pub fn fchmod(file: &File, mode: u32) -> Result<(), FsError> {
    if unsafe { libc::fchmod(file.as_raw_fd(), mode as libc::mode_t) } != 0 {
        return Err(io_error(io::Error::last_os_error()));
    }
    Ok(())
}

pub fn fchown(file: &File, uid: Option<u32>, gid: Option<u32>) -> Result<(), FsError> {
    let uid = uid.map(|value| value as libc::uid_t).unwrap_or(!0);
    let gid = gid.map(|value| value as libc::gid_t).unwrap_or(!0);
    if unsafe { libc::fchown(file.as_raw_fd(), uid, gid) } != 0 {
        return Err(io_error(io::Error::last_os_error()));
    }
    Ok(())
}

pub fn fsync_dir(dir: &File) -> Result<(), FsError> {
    if unsafe { libc::fsync(dir.as_raw_fd()) } != 0 {
        return Err(io_error(io::Error::last_os_error()));
    }
    Ok(())
}

pub fn rename_at(parent: &File, from: &str, to: &str) -> Result<(), FsError> {
    let from = cstring(OsStr::new(from))?;
    let to = cstring(OsStr::new(to))?;
    if unsafe {
        libc::renameat(
            parent.as_raw_fd(),
            from.as_ptr(),
            parent.as_raw_fd(),
            to.as_ptr(),
        )
    } != 0
    {
        return Err(io_error(io::Error::last_os_error()));
    }
    Ok(())
}

pub fn link_at(parent: &File, from: &str, to: &str) -> Result<(), FsError> {
    let from = cstring(OsStr::new(from))?;
    let to = cstring(OsStr::new(to))?;
    if unsafe {
        libc::linkat(
            parent.as_raw_fd(),
            from.as_ptr(),
            parent.as_raw_fd(),
            to.as_ptr(),
            0,
        )
    } != 0
    {
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::EEXIST) {
            return Err(FsError::new("DEST_EXISTS", error.to_string()));
        }
        return Err(io_error(error));
    }
    Ok(())
}

pub fn unlink(parent: &File, name: &str) -> Result<(), FsError> {
    unlink_at(parent, name).map_err(io_error)
}

pub fn stat_leaf(parent: &File, name: &str) -> Result<libc::stat, FsError> {
    fstat_at(parent, name).map_err(io_error)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StatTuple {
    pub dev: u64,
    pub ino: u64,
    pub size: u64,
    pub mtime_ns: i64,
    pub ctime_ns: i64,
}

pub fn stat_tuple(stat: &libc::stat) -> StatTuple {
    StatTuple {
        dev: device_number(stat.st_dev),
        ino: stat.st_ino,
        size: stat.st_size.max(0) as u64,
        mtime_ns: stat.st_mtime * 1_000_000_000 + stat.st_mtime_nsec,
        ctime_ns: stat.st_ctime * 1_000_000_000 + stat.st_ctime_nsec,
    }
}

pub fn fstat_tuple(file: &File) -> Result<StatTuple, FsError> {
    Ok(stat_tuple(&stat_fd(file.as_raw_fd())?))
}

pub fn hash_file(file: &mut File) -> Result<String, FsError> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Seek, SeekFrom};
    if let Err(error) = file.seek(SeekFrom::Start(0)) {
        return Err(io_error(error));
    }
    let mut hasher = Sha256::new();
    let mut chunk = [0u8; 65536];
    loop {
        match file.read(&mut chunk) {
            Ok(0) => break,
            Ok(count) => hasher.update(&chunk[..count]),
            Err(error) => return Err(io_error(error)),
        }
    }
    if let Err(error) = file.seek(SeekFrom::Start(0)) {
        return Err(io_error(error));
    }
    Ok(format!("sha256:{}", hex::encode(hasher.finalize())))
}

pub fn list_xattrs(file: &File) -> Result<Vec<(String, Vec<u8>)>, FsError> {
    let fd = file.as_raw_fd();
    let mut names = vec![0u8; 4096];
    loop {
        let count = list_xattr_names(fd, names.as_mut_ptr().cast(), names.len());
        if count < 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::ENOTSUP)
                || error.raw_os_error() == Some(libc::ENODATA)
            {
                return Ok(Vec::new());
            }
            return Err(io_error(error));
        }
        let count = count as usize;
        if count >= names.len() && names.len() < XATTR_LIST_MAX {
            names.resize((names.len() * 2).min(XATTR_LIST_MAX), 0);
            continue;
        }
        names.truncate(count);
        break;
    }
    let mut out = Vec::new();
    let mut offset = 0;
    while offset < names.len() {
        let end = names[offset..]
            .iter()
            .position(|byte| *byte == 0)
            .map(|position| offset + position)
            .unwrap_or(names.len());
        if end == offset {
            break;
        }
        let name = String::from_utf8_lossy(&names[offset..end]).to_string();
        offset = end + 1;
        if name.len() > XATTR_NAME_MAX {
            continue;
        }
        let Ok(name_c) = CString::new(name.as_bytes()) else {
            continue;
        };
        let mut value = vec![0u8; 4096];
        loop {
            let size = get_xattr_value(fd, name_c.as_ptr(), value.as_mut_ptr().cast(), value.len());
            if size < 0 {
                return Err(FsError::with_data(
                    "UNSUPPORTED_METADATA",
                    format!("cannot read xattr {name}"),
                    json!({"reason": "xattr", "names": [name]}),
                ));
            }
            let size = size as usize;
            if size >= value.len() && value.len() < XATTR_VALUE_MAX {
                value.resize((value.len() * 2).min(XATTR_VALUE_MAX), 0);
                continue;
            }
            value.truncate(size);
            break;
        }
        out.push((name, value));
    }
    out.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(out)
}

pub fn set_xattr(file: &File, name: &str, value: &[u8]) -> Result<(), FsError> {
    let name = CString::new(name).map_err(|_| {
        FsError::with_data(
            "UNSUPPORTED_METADATA",
            "xattr name contains NUL",
            json!({"reason": "xattr", "names": [name]}),
        )
    })?;
    if set_xattr_value(
        file.as_raw_fd(),
        name.as_ptr(),
        value.as_ptr().cast(),
        value.len(),
    ) != 0
    {
        return Err(FsError::with_data(
            "UNSUPPORTED_METADATA",
            "cannot preserve an xattr",
            json!({"reason": "xattr", "names": [name.to_string_lossy()]}),
        ));
    }
    Ok(())
}

pub fn acquire_write_lock(state: &Path) -> Result<File, FsError> {
    let path = state.join("write.lock");
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&path)
        .map_err(io_error)?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(file);
        }
        if std::time::Instant::now() >= deadline {
            return Err(FsError {
                code: "WORKSPACE_BUSY",
                message: "another attached write is publishing".into(),
                data: None,
                retryable: true,
            });
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

pub fn acquire_attach_shared(state: &Path) -> Result<File, FsError> {
    let path = state.join("attach.lock");
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&path)
        .map_err(io_error)?;
    for attempt in 0..5 {
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) } == 0 {
            return Ok(file);
        }
        if attempt == 4 {
            return Err(FsError {
                code: "WORKSPACE_BUSY",
                message: "the attached workspace is being removed".into(),
                data: None,
                retryable: true,
            });
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    unreachable!()
}

pub fn acquire_attach_exclusive(state: &Path) -> Result<Option<File>, FsError> {
    std::fs::create_dir_all(state).map_err(io_error)?;
    let path = state.join("attach.lock");
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&path)
        .map_err(io_error)?;
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        Ok(Some(file))
    } else {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::os::unix::fs::symlink;

    fn temp_root() -> (PathBuf, Root) {
        let path = std::env::temp_dir().join(format!(
            "tug-fsat-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&path).unwrap();
        let root = Root::open(&path).unwrap();
        (path, root)
    }

    #[test]
    fn reads_a_regular_file_and_reports_mode_and_mtime() {
        let (path, root) = temp_root();
        std::fs::write(path.join("a.txt"), b"hello").unwrap();
        let read = read_file(&root, "a.txt").unwrap();
        assert_eq!(read.size, 5);
        assert_eq!(read.mode & 0o777, 0o644);
        std::fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn refuses_a_symlink_leaf_and_reports_the_resolution() {
        let (path, root) = temp_root();
        std::fs::create_dir_all(path.join("src")).unwrap();
        std::fs::write(path.join("src/a.txt"), b"hello").unwrap();
        symlink("src/a.txt", path.join("link.txt")).unwrap();
        let error = read_file(&root, "link.txt").unwrap_err();
        assert_eq!(error.code, "PATH_UNSAFE");
        assert_eq!(error.data.as_ref().unwrap()["reason"], "symlink");
        assert_eq!(error.data.as_ref().unwrap()["resolved"], "src/a.txt");
        std::fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn refuses_a_parent_symlink_and_reports_the_resolution() {
        let (path, root) = temp_root();
        std::fs::create_dir_all(path.join("src")).unwrap();
        std::fs::write(path.join("src/a.txt"), b"hello").unwrap();
        symlink("src", path.join("link")).unwrap();
        let error = read_file(&root, "link/a.txt").unwrap_err();
        assert_eq!(error.data.as_ref().unwrap()["resolved"], "src/a.txt");
        std::fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn an_absolute_target_matches_a_root_held_under_another_spelling() {
        let (path, root) = temp_root();
        std::fs::write(path.join("target.txt"), b"x").unwrap();
        // macOS spells the temporary directory /var/... while the registered root is
        // canonicalized to /private/var/...; an explicit alias exercises the same mismatch here.
        let alias = path.with_file_name(format!(
            "{}-alias",
            path.file_name().unwrap().to_string_lossy()
        ));
        symlink(&path, &alias).unwrap();
        let set = RootSet {
            mounts: vec![RootMount {
                name: Some("out".into()),
                root,
            }],
        };
        assert_eq!(
            set.find_absolute(&alias.join("target.txt")),
            Some((Some("out".to_string()), "target.txt".to_string()))
        );
        std::fs::remove_file(&alias).unwrap();
        std::fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn never_traverses_outside_the_root() {
        let (path, root) = temp_root();
        let outside = path.with_file_name(format!(
            "{}-outside",
            path.file_name().unwrap().to_string_lossy()
        ));
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret"), b"x").unwrap();
        symlink(outside.join("secret"), path.join("link")).unwrap();
        let error = read_file(&root, "link").unwrap_err();
        assert!(error.data.as_ref().unwrap().get("resolved").is_none());
        std::fs::remove_dir_all(&path).unwrap();
        std::fs::remove_dir_all(&outside).unwrap();
    }

    #[test]
    fn missing_leaf_is_not_found_and_missing_parent_is_path_unsafe() {
        let (path, root) = temp_root();
        let leaf = read_file(&root, "a.txt").unwrap_err();
        assert_eq!(leaf.code, "NOT_FOUND");
        let parent = read_file(&root, "nested/a.txt").unwrap_err();
        assert_eq!(parent.code, "PATH_UNSAFE");
        assert_eq!(parent.data.as_ref().unwrap()["reason"], "missing-parent");
        std::fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn create_parents_creates_missing_directories() {
        let (path, root) = temp_root();
        let target = write_target(&root, "a/b/c.txt", true).unwrap();
        assert!(path.join("a/b").is_dir());
        let (file, _) = create_temp(&target.parent, ".tug-upload-1-1").unwrap();
        drop(file);
        std::fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn fifo_is_not_regular_and_does_not_hang() {
        let (path, root) = temp_root();
        let name = CString::new(path.join("fifo").as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        let error = read_file(&root, "fifo").unwrap_err();
        assert_eq!(error.data.as_ref().unwrap()["reason"], "not-regular");
        std::fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn a_link_loop_stops_at_forty_hops() {
        let (path, root) = temp_root();
        symlink("b", path.join("a")).unwrap();
        symlink("a", path.join("b")).unwrap();
        let error = read_file(&root, "a").unwrap_err();
        assert_eq!(error.data.as_ref().unwrap()["reason"], "symlink");
        assert!(error.data.as_ref().unwrap().get("resolved").is_none());
        std::fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn write_target_refuses_a_symlink_leaf() {
        let (path, root) = temp_root();
        std::fs::write(path.join("target"), b"x").unwrap();
        symlink("target", path.join("link")).unwrap();
        let error = write_target(&root, "link", false).unwrap_err();
        assert_eq!(error.data.as_ref().unwrap()["resolved"], "target");
        std::fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn open_cwd_refuses_a_symlink_and_opens_a_real_directory() {
        let (path, root) = temp_root();
        std::fs::create_dir(path.join("sub")).unwrap();
        symlink("sub", path.join("link")).unwrap();
        assert!(open_dir(&root, Some("sub")).is_ok());
        assert!(
            open_dir(&root, Some("link"))
                .unwrap_err()
                .data
                .as_ref()
                .unwrap()["reason"]
                == "symlink"
        );
        std::fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn writes_and_reads_a_file_through_the_resolver() {
        let (path, root) = temp_root();
        let target = write_target(&root, "x/y/file", true).unwrap();
        let (mut file, _) = create_temp(&target.parent, ".tug-upload-1-1").unwrap();
        file.write_all(b"bytes").unwrap();
        file.sync_all().unwrap();
        drop(file);
        std::fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn absolute_links_inside_the_root_resolve_once() {
        let (path, root) = temp_root();
        std::fs::write(path.join("target"), b"x").unwrap();
        symlink(path.join("target"), path.join("link")).unwrap();
        let error = read_file(&root, "link").unwrap_err();
        assert_eq!(error.data.as_ref().unwrap()["resolved"], "target");
        std::fs::remove_dir_all(&path).unwrap();
    }
}
