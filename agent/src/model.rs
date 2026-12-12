//! Wire model: manifest entries, policies, plans, job records.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    pub path: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub mode: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default, rename = "mtimeMs")]
    pub mtime_ms: u64,
    #[serde(default)]
    pub digest: Option<String>,
    #[serde(default)]
    pub link: Option<String>,
}

impl Entry {
    pub fn is_dir(&self) -> bool {
        self.kind == "dir"
    }

    pub fn is_symlink(&self) -> bool {
        self.kind == "symlink"
    }

    pub fn validate(&self) -> Result<(), String> {
        validate_path(&self.path)?;
        match self.kind.as_str() {
            "file" | "dir" | "symlink" => {}
            other => return Err(format!("unknown entry type {other}")),
        }
        if self.is_symlink() && self.link.is_none() {
            return Err("symlink entry without target".into());
        }
        if let Some(digest) = &self.digest {
            if !is_digest(digest) {
                return Err(format!("invalid digest {digest}"));
            }
        }
        Ok(())
    }
}

pub fn validate_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.starts_with('/') || path.contains('\0') {
        return Err(format!("unsafe path {path:?}"));
    }
    for segment in path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(format!("unsafe path {path:?}"));
        }
    }
    Ok(())
}

pub fn is_digest(value: &str) -> bool {
    let Some(hex) = value.strip_prefix("sha256:") else {
        return false;
    };
    hex.len() == 64 && hex.chars().all(|c| c.is_ascii_hexdigit())
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Manifest {
    pub entries: Vec<Entry>,
    pub digest: String,
}

impl Manifest {
    pub fn empty() -> Self {
        Self {
            entries: Vec::new(),
            digest: digest_of(&[]),
        }
    }

    pub fn from_entries(mut entries: Vec<Entry>) -> Result<Self, String> {
        entries.sort_by(|left, right| left.path.as_bytes().cmp(right.path.as_bytes()));
        let mut previous: Option<&Entry> = None;
        for entry in &entries {
            entry.validate()?;
            if let Some(last) = previous {
                if last.path == entry.path {
                    return Err(format!("duplicate path {}", entry.path));
                }
                if entry.path.starts_with(&format!("{}/", last.path)) && !last.is_dir() {
                    return Err(format!(
                        "{} is a child of a non-directory {}",
                        entry.path, last.path
                    ));
                }
            }
            previous = Some(entry);
        }
        Ok(Self {
            digest: digest_of(&entries),
            entries,
        })
    }
}

pub fn digest_of(entries: &[Entry]) -> String {
    let mut hasher = Sha256::new();
    for entry in entries {
        let size = entry.size.to_string();
        let mtime = entry.mtime_ms.to_string();
        let fields = [
            entry.kind.as_str(),
            entry.path.as_str(),
            entry.mode.as_str(),
            size.as_str(),
            mtime.as_str(),
            entry.digest.as_deref().unwrap_or(""),
            entry.link.as_deref().unwrap_or(""),
        ];
        hasher.update(fields.join("\0").as_bytes());
        hasher.update(b"\n");
    }
    format!("sha256:{}", hex::encode(hasher.finalize()))
}

/// The managed-sync policy. Protocol 1.4 has one contract: excludes and the include `only`
/// prefixes. `preserve` and `deleteManaged` were removed with the 1.3 clean break; an old state
/// file may still carry them and Serde ignores unknown fields when the state is loaded.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    #[serde(default)]
    pub excludes: Vec<String>,
    /// Literal, anchored path prefixes. Empty means no include restriction.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub only: Vec<String>,
}

impl Policy {
    pub fn compile(&self) -> Result<CompiledPolicy, String> {
        let only = normalize_only(&self.only)?;
        Ok(CompiledPolicy {
            excludes: compile_all(&self.excludes)?,
            only: only
                .iter()
                .map(|prefix| prefix.trim_start_matches('/').to_string())
                .collect(),
        })
    }
}

#[derive(Debug, Clone)]
pub struct CompiledPolicy {
    excludes: Vec<Pattern>,
    /// Normalized prefixes without a leading slash, sorted by byte order and unique.
    only: Vec<String>,
}

impl CompiledPolicy {
    /// The one classification: a path is managed when no exclude matches and, with a non-empty
    /// include set, the path is a prefix or an ancestor of a prefix. Exclude always wins.
    pub fn is_managed(&self, path: &str, is_dir: bool) -> bool {
        if matches_with_ancestors(&self.excludes, path, is_dir) {
            return false;
        }
        if self.only.is_empty() {
            return true;
        }
        let clean = path.trim_matches('/');
        if clean.is_empty() {
            // The root is the ancestor of every prefix.
            return true;
        }
        self.only.iter().any(|prefix| {
            clean == prefix
                || clean
                    .strip_prefix(prefix)
                    .is_some_and(|rest| rest.starts_with('/'))
                || prefix
                    .strip_prefix(clean)
                    .is_some_and(|rest| rest.starts_with('/'))
        })
    }
}

/// Validate and normalize `only`: anchored literal prefixes, byte-exact, sorted and deduplicated.
pub fn normalize_only(entries: &[String]) -> Result<Vec<String>, String> {
    if entries.len() > MAX_MATCHER_PATTERNS {
        return Err(format!(
            "policy has {} only prefixes; the limit is {MAX_MATCHER_PATTERNS}",
            entries.len()
        ));
    }
    let mut normalized = Vec::with_capacity(entries.len());
    for entry in entries {
        if entry.len() > MAX_MATCHER_PATTERN_BYTES {
            return Err(format!(
                "only prefix is {} bytes; the limit is {MAX_MATCHER_PATTERN_BYTES}",
                entry.len()
            ));
        }
        if !entry.starts_with('/') {
            return Err(format!("only prefix {entry:?} must start with /"));
        }
        if entry == "/" {
            return Err("only prefix \"/\" is the whole tree, not a prefix".into());
        }
        if entry.contains('\0') {
            return Err("only prefix must not contain NUL".into());
        }
        if entry
            .chars()
            .any(|character| matches!(character, '*' | '?' | '[' | ']' | '\\'))
        {
            return Err(format!(
                "only prefix {entry:?} must be literal; glob characters are not allowed"
            ));
        }
        let trimmed = entry.trim_end_matches('/');
        if trimmed == "/" || trimmed.is_empty() {
            return Err("only prefix \"/\" is the whole tree, not a prefix".into());
        }
        let body = &trimmed[1..];
        if body.starts_with('/') {
            return Err(format!(
                "only prefix {entry:?} must not contain empty segments"
            ));
        }
        let segments: Vec<&str> = body.split('/').collect();
        if segments
            .iter()
            .any(|segment| segment.is_empty() || *segment == "." || *segment == "..")
        {
            return Err(format!(
                "only prefix {entry:?} must not contain empty, . or .. segments"
            ));
        }
        if segments.len() > MAX_MATCHER_SEGMENTS {
            return Err(format!(
                "only prefix {entry:?} has more than {MAX_MATCHER_SEGMENTS} segments"
            ));
        }
        normalized.push(trimmed.to_string());
    }
    normalized.sort_by(|left, right| left.as_bytes().cmp(right.as_bytes()));
    normalized.dedup();
    Ok(normalized)
}

/// Public entry point for the controller's portable evaluator and the classify oracle.
pub fn matches_with_ancestors(patterns: &[Pattern], path: &str, is_dir: bool) -> bool {
    let parts: Vec<&str> = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    for end in 1..=parts.len() {
        let prefix = parts[..end].join("/");
        let prefix_is_dir = end < parts.len() || is_dir;
        if patterns
            .iter()
            .any(|pattern| pattern.matches(&prefix, prefix_is_dir))
        {
            return true;
        }
    }
    false
}

/// Wire form of one compiled path segment.
///
/// `{"kind":"any-depth"}` matches zero or more path segments; `{"kind":"glob","glob":"name"}`
/// matches exactly one segment through `glob_match`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "glob", rename_all = "kebab-case")]
pub enum Segment {
    AnyDepth,
    Glob(String),
}

/// Wire form of one compiled exclude pattern.
///
/// Serde emits the fields in declaration order; that order is the canonical encoding used by
/// [`matcher_digest`]. Do not reorder the fields without bumping [`MATCHER_VERSION`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pattern {
    pub anchored: bool,
    pub dir_only: bool,
    pub has_slash: bool,
    pub segments: Vec<Segment>,
}

/// Versioned envelope returned by `policy.compile` and hashed by `matcher_digest`.
///
/// Version 1 has no `only` field at all; an empty `only` therefore serializes byte-identically to
/// the pre-1.4 envelope. A non-empty `only` is version 2 and carries the field after `patterns`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatcherAst {
    pub version: u64,
    pub patterns: Vec<Pattern>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub only: Vec<String>,
}

/// Version 1 is the excludes-only envelope; version 2 adds `only`. `MATCHER_VERSION` stays 1.
pub const MATCHER_VERSION: u64 = 1;
pub const MATCHER_VERSION_ONLY: u64 = 2;
pub const MAX_MATCHER_PATTERNS: usize = 4096;
pub const MAX_MATCHER_SEGMENTS: usize = 64;
pub const MAX_MATCHER_PATTERN_BYTES: usize = 4096;
pub const MAX_MATCHER_ENTRIES: usize = 10_000;
pub const MAX_MATCHER_PATH_BYTES: usize = 4096;

/// Compile patterns and `only` for the invariant path. The bounds are protocol limits, not
/// matcher limits.
pub fn compile_matcher(patterns: &[String], only: &[String]) -> Result<MatcherAst, String> {
    if patterns.len() > MAX_MATCHER_PATTERNS {
        return Err(format!(
            "policy has {} patterns; the limit is {MAX_MATCHER_PATTERNS}",
            patterns.len()
        ));
    }
    for pattern in patterns {
        if pattern.len() > MAX_MATCHER_PATTERN_BYTES {
            return Err(format!(
                "pattern is {} bytes; the limit is {MAX_MATCHER_PATTERN_BYTES}",
                pattern.len()
            ));
        }
        if pattern.split('/').count() > MAX_MATCHER_SEGMENTS {
            return Err(format!(
                "pattern {pattern:?} has more than {MAX_MATCHER_SEGMENTS} segments"
            ));
        }
    }
    let only = normalize_only(only)?;
    Ok(MatcherAst {
        version: if only.is_empty() {
            MATCHER_VERSION
        } else {
            MATCHER_VERSION_ONLY
        },
        patterns: compile_all(patterns)?,
        only,
    })
}

/// SHA-256 over the canonical JSON of a matcher envelope (`serde_json::to_vec`).
///
/// The v1 envelope is `{"version":1,"patterns":[...]}`; the v2 envelope appends `"only":[...]`
/// after `patterns`. Pattern fields serialize in declaration order (`anchored`, `dirOnly`,
/// `hasSlash`, `segments`), and each segment serializes as `{"kind":"any-depth"}` or
/// `{"kind":"glob","glob":"..."}`. Serde produces no whitespace.
pub fn matcher_digest(ast: &MatcherAst) -> String {
    let bytes = serde_json::to_vec(ast).expect("matcher AST serialization cannot fail");
    format!("sha256:{}", sha256_hex(&bytes))
}

/// Compile and hash in one step; used by the agent and by the controller-facing RPC.
pub fn compile_matcher_digest(
    patterns: &[String],
    only: &[String],
) -> Result<(MatcherAst, String), String> {
    let ast = compile_matcher(patterns, only)?;
    let digest = matcher_digest(&ast);
    Ok((ast, digest))
}

/// Hash patterns without the RPC bounds. Journal policies written by a legacy controller keep
/// their previous behavior; only the new wire path enforces the protocol limits.
pub fn matcher_digest_for(patterns: &[String], only: &[String]) -> Result<String, String> {
    let only = normalize_only(only)?;
    let ast = MatcherAst {
        version: if only.is_empty() {
            MATCHER_VERSION
        } else {
            MATCHER_VERSION_ONLY
        },
        patterns: compile_all(patterns)?,
        only,
    };
    Ok(matcher_digest(&ast))
}

fn compile_all(patterns: &[String]) -> Result<Vec<Pattern>, String> {
    patterns
        .iter()
        .map(|pattern| {
            compile_pattern(pattern).ok_or_else(|| format!("invalid exclude pattern {pattern:?}"))
        })
        .collect()
}

fn compile_pattern(pattern: &str) -> Option<Pattern> {
    if pattern.contains('\0') {
        return None;
    }
    let anchored = pattern.starts_with('/');
    let dir_only = pattern.ends_with('/');
    let body = pattern.trim_start_matches('/').trim_end_matches('/');
    if body.is_empty() || body.split('/').any(|segment| segment == "..") {
        return None;
    }
    let has_slash = body.contains('/');
    let segments = body
        .split('/')
        .map(|segment| {
            if segment == "**" {
                Segment::AnyDepth
            } else {
                Segment::Glob(segment.to_string())
            }
        })
        .collect();
    Some(Pattern {
        anchored,
        dir_only,
        has_slash,
        segments,
    })
}

impl Pattern {
    fn matches(&self, path: &str, is_dir: bool) -> bool {
        if self.dir_only && !is_dir {
            return false;
        }
        let parts: Vec<&str> = path
            .split('/')
            .filter(|segment| !segment.is_empty())
            .collect();
        if self.anchored {
            return match_segments(&self.segments, &parts);
        }
        if self.has_slash
            || self
                .segments
                .iter()
                .any(|segment| matches!(segment, Segment::AnyDepth))
        {
            return (0..parts.len()).any(|start| match_segments(&self.segments, &parts[start..]));
        }
        match parts.last() {
            Some(name) => match_segments(&self.segments, &[name]),
            None => false,
        }
    }
}

fn match_segments(pattern: &[Segment], parts: &[&str]) -> bool {
    match pattern.split_first() {
        None => parts.is_empty(),
        Some((Segment::AnyDepth, rest)) => {
            (0..=parts.len()).any(|take| match_segments(rest, &parts[take..]))
        }
        Some((Segment::Glob(glob), rest)) => match parts.split_first() {
            Some((first, tail)) => glob_match(glob, first) && match_segments(rest, tail),
            None => false,
        },
    }
}

fn glob_match(glob: &str, text: &str) -> bool {
    fn walk(glob: &[char], text: &[char]) -> bool {
        match glob.split_first() {
            None => text.is_empty(),
            Some(('*', rest)) => (0..=text.len()).any(|take| walk(rest, &text[take..])),
            Some(('?', rest)) => !text.is_empty() && walk(rest, &text[1..]),
            Some((expected, rest)) => text.first() == Some(expected) && walk(rest, &text[1..]),
        }
    }
    let glob: Vec<char> = glob.chars().collect();
    let text: Vec<char> = text.chars().collect();
    walk(&glob, &text)
}

// JobState is defined here and used once execution lands.
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum JobState {
    Starting,
    Running,
    CancelRequested,
    Succeeded,
    Failed,
    Cancelled,
    Unknown,
}

#[allow(dead_code)]
impl fmt::Display for JobState {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let text = match self {
            JobState::Starting => "starting",
            JobState::Running => "running",
            JobState::CancelRequested => "cancel-requested",
            JobState::Succeeded => "succeeded",
            JobState::Failed => "failed",
            JobState::Cancelled => "cancelled",
            JobState::Unknown => "unknown",
        };
        formatter.write_str(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(path: &str, kind: &str) -> Entry {
        Entry {
            path: path.into(),
            kind: kind.into(),
            mode: if kind == "dir" {
                "0755".into()
            } else {
                "0644".into()
            },
            size: 0,
            mtime_ms: 0,
            digest: if kind == "file" {
                Some(format!("sha256:{}", "0".repeat(64)))
            } else {
                None
            },
            link: if kind == "symlink" {
                Some("target".into())
            } else {
                None
            },
        }
    }

    #[test]
    fn manifest_digest_is_order_independent_after_sorting() {
        let left = Manifest::from_entries(vec![entry("b", "file"), entry("a", "file")]).unwrap();
        let right = Manifest::from_entries(vec![entry("a", "file"), entry("b", "file")]).unwrap();
        assert_eq!(left.digest, right.digest);
        assert_eq!(left.entries[0].path, "a");
    }

    #[test]
    fn duplicate_and_child_paths_are_rejected() {
        assert!(Manifest::from_entries(vec![entry("a", "file"), entry("a", "file")]).is_err());
        assert!(Manifest::from_entries(vec![entry("a", "file"), entry("a/b", "file")]).is_err());
    }

    #[test]
    fn unsafe_paths_are_rejected() {
        for path in ["/abs", "a/../b", "./a", "a//b", ""] {
            assert!(validate_path(path).is_err(), "{path}");
        }
    }

    #[test]
    fn exclude_patterns_match_like_rsync_subset() {
        let policy = Policy {
            excludes: vec![
                "target/".into(),
                "/dist".into(),
                "*.log".into(),
                "build/**".into(),
            ],
            ..Default::default()
        }
        .compile()
        .unwrap();
        assert!(!policy.is_managed("target", true));
        assert!(!policy.is_managed("a/target", true));
        assert!(!policy.is_managed("a/target/file", false));
        assert!(policy.is_managed("target.txt", false));
        assert!(!policy.is_managed("dist/app", false));
        assert!(policy.is_managed("pkg/dist", true));
        assert!(!policy.is_managed("a/b.log", false));
        assert!(!policy.is_managed("build/a/b", false));
        assert!(!policy.is_managed("pkg/build/a", false));
    }

    #[test]
    fn only_prefixes_are_anchored_literals_and_excludes_win() {
        let policy = Policy {
            excludes: vec!["services/api/secret/".into()],
            only: vec![
                "/services/api/".into(),
                "/docs/public".into(),
                "/services/api".into(),
            ],
        }
        .compile()
        .unwrap();
        // The prefixes themselves, their ancestors and their descendants are managed.
        assert!(policy.is_managed("services", true));
        assert!(policy.is_managed("services/api", true));
        assert!(policy.is_managed("services/api/app.rs", false));
        assert!(policy.is_managed("docs", true));
        assert!(policy.is_managed("docs/public/index.html", false));
        // A sibling of a prefix is not managed, and neither is an unrelated root path.
        assert!(!policy.is_managed("docs/private", true));
        assert!(!policy.is_managed("services/web", false));
        assert!(!policy.is_managed("README.md", false));
        // An exclude wins inside an included prefix.
        assert!(!policy.is_managed("services/api/secret", true));
        assert!(!policy.is_managed("services/api/secret/key", false));
        // The root is the ancestor of every prefix.
        assert!(policy.is_managed("", true));
        assert!(!policy.is_managed(".", true));
    }

    #[test]
    fn only_validation_rejects_every_invalid_form() {
        for entry in [
            "", "relative", "/", "//a", "/a//b", "/a/./b", "/a/../b", "/a*b", "/a?b", "/a[b]",
            "/a\\b", "/a\0b",
        ] {
            assert!(
                normalize_only(&[entry.to_string()]).is_err(),
                "only prefix {entry:?} should be refused"
            );
        }
        assert_eq!(
            normalize_only(&["/b/".into(), "/a".into(), "/b".into(), "/a/".into(),]).unwrap(),
            vec!["/a".to_string(), "/b".to_string()]
        );
        assert!(normalize_only(&["/é".into(), "/資料".into()]).is_ok());
        assert!(normalize_only(&[format!("/{}", "a".repeat(MAX_MATCHER_PATTERN_BYTES))]).is_err());
    }

    #[test]
    fn matcher_ast_has_a_stable_canonical_encoding() {
        let (ast, digest) =
            compile_matcher_digest(&["build/**".into(), "/dist".into()], &[]).unwrap();
        let json = serde_json::to_string(&ast).unwrap();
        assert_eq!(
            json,
            r#"{"version":1,"patterns":[{"anchored":false,"dirOnly":false,"hasSlash":true,"segments":[{"kind":"glob","glob":"build"},{"kind":"any-depth"}]},{"anchored":true,"dirOnly":false,"hasSlash":false,"segments":[{"kind":"glob","glob":"dist"}]}]}"#
        );
        assert_eq!(digest, format!("sha256:{}", sha256_hex(json.as_bytes())));
        assert_eq!(matcher_digest(&ast), digest);
    }

    #[test]
    fn a_matcher_with_only_is_version_two_and_stable() {
        let (ast, digest) = compile_matcher_digest(
            &["build/**".into(), "/dist".into()],
            &["/services/api/".into(), "/docs/public".into()],
        )
        .unwrap();
        assert_eq!(ast.version, MATCHER_VERSION_ONLY);
        let json = serde_json::to_string(&ast).unwrap();
        assert_eq!(
            json,
            r#"{"version":2,"patterns":[{"anchored":false,"dirOnly":false,"hasSlash":true,"segments":[{"kind":"glob","glob":"build"},{"kind":"any-depth"}]},{"anchored":true,"dirOnly":false,"hasSlash":false,"segments":[{"kind":"glob","glob":"dist"}]}],"only":["/docs/public","/services/api"]}"#
        );
        assert_eq!(digest, format!("sha256:{}", sha256_hex(json.as_bytes())));
        let (_, again) = compile_matcher_digest(
            &["build/**".into(), "/dist".into()],
            &["/services/api".into(), "/docs/public/".into()],
        )
        .unwrap();
        assert_eq!(digest, again);
    }

    #[test]
    fn compile_matcher_enforces_protocol_bounds() {
        assert!(compile_matcher(&vec!["a".to_string(); MAX_MATCHER_PATTERNS], &[]).is_ok());
        assert!(compile_matcher(&vec!["a".to_string(); MAX_MATCHER_PATTERNS + 1], &[]).is_err());
        assert!(compile_matcher(&["x".repeat(MAX_MATCHER_PATTERN_BYTES)], &[]).is_ok());
        assert!(compile_matcher(&["x".repeat(MAX_MATCHER_PATTERN_BYTES + 1)], &[]).is_err());
        let long = vec!["a".to_string(); MAX_MATCHER_SEGMENTS].join("/");
        assert!(compile_matcher(&[long], &[]).is_ok());
        let too_long = vec!["a".to_string(); MAX_MATCHER_SEGMENTS + 1].join("/");
        assert!(compile_matcher(&[too_long], &[]).is_err());
        assert!(compile_matcher(&["".into()], &[]).is_err());
        assert!(compile_matcher(&["a/../b".into()], &[]).is_err());
    }

    #[test]
    fn matcher_fixture_agrees_with_the_normative_examples() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../protocol/fixtures/matcher.json"
        );
        let fixture: serde_json::Value = serde_json::from_slice(
            &std::fs::read(path).unwrap_or_else(|error| panic!("read {path}: {error}")),
        )
        .expect("matcher fixture is valid JSON");
        let cases = fixture["cases"].as_array().expect("cases array");
        for case in cases {
            let name = case["name"].as_str().unwrap_or("unnamed");
            let patterns: Vec<String> = case["patterns"]
                .as_array()
                .expect("patterns array")
                .iter()
                .map(|value| value.as_str().expect("pattern string").to_string())
                .collect();
            let only: Vec<String> = case
                .get("only")
                .and_then(|value| value.as_array())
                .map(|values| {
                    values
                        .iter()
                        .map(|value| value.as_str().expect("only string").to_string())
                        .collect()
                })
                .unwrap_or_default();
            let compiled =
                compile_matcher(&patterns, &only).unwrap_or_else(|error| panic!("{name}: {error}"));
            let policy = CompiledPolicy {
                excludes: compiled.patterns.clone(),
                only: compiled
                    .only
                    .iter()
                    .map(|prefix| prefix.trim_start_matches('/').to_string())
                    .collect(),
            };
            let entries = case["paths"].as_array().expect("paths array");
            for entry in entries {
                let path = entry["path"].as_str().expect("path string");
                let is_dir = entry["isDir"].as_bool().expect("isDir bool");
                let excluded = entry["excluded"].as_bool().expect("excluded bool");
                assert_eq!(
                    policy.is_managed(path, is_dir),
                    !excluded,
                    "{name}: {path} isDir={is_dir}"
                );
            }
        }
    }
}
