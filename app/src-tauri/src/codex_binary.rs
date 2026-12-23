#[cfg(not(target_os = "macos"))]
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, Metadata};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

pub(crate) fn codex_candidates() -> Vec<PathBuf> {
    if let Some(configured) = crate::ai_runtime::explicit_codex_candidates() {
        return configured;
    }
    auto_codex_candidates()
}

pub(crate) fn auto_codex_candidates() -> Vec<PathBuf> {
    let home = std::env::home_dir();
    let runtime = std::env::var_os("CODEX_APP_RUNTIME_CLI_PATH");
    let search_path = std::env::var_os("PATH");
    #[cfg(target_os = "macos")]
    return macos::discover(home.as_deref(), runtime, search_path.as_deref());
    #[cfg(not(target_os = "macos"))]
    legacy_discovery(home.as_deref(), runtime, search_path.as_deref())
}

#[cfg(not(target_os = "macos"))]
fn legacy_discovery(
    home: Option<&Path>,
    runtime: Option<OsString>,
    search_path: Option<&OsStr>,
) -> Vec<PathBuf> {
    let name = if cfg!(windows) { "codex.exe" } else { "codex" };
    let runtime = runtime.map(PathBuf::from).filter(|path| path.is_absolute());
    let from_path = search_path.and_then(|path| {
        std::env::split_paths(path).find_map(|directory| {
            #[cfg(windows)]
            let candidates = [directory.join(name), directory.join("codex.cmd")];
            #[cfg(not(windows))]
            let candidates = [directory.join(name)];
            candidates
                .into_iter()
                .find_map(|candidate| executable(&candidate).map(|(path, _)| path))
        })
    });
    let local_install = home.map(|home| home.join(".local/bin").join(name));
    let mut seen = std::collections::HashSet::new();
    // Keep the existing first PATH match on hosts without Apple's signature verification.
    [runtime, from_path, local_install]
        .into_iter()
        .flatten()
        .filter_map(|path| executable(&path).map(|(path, _)| path))
        .filter(|path| seen.insert(path.clone()))
        .collect()
}

pub(crate) fn executable(requested: &Path) -> Option<(PathBuf, Metadata)> {
    let path = requested.canonicalize().ok()?;
    let metadata = path.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some((path, metadata))
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct FileIdentity {
    size: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

impl From<Metadata> for FileIdentity {
    fn from(metadata: Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Self {
            size: metadata.len(),
            modified: metadata.modified().ok(),
            #[cfg(unix)]
            device: metadata.dev(),
            #[cfg(unix)]
            inode: metadata.ino(),
        }
    }
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
enum PrereleaseIdentifier {
    Number(u64),
    Label(String),
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct CliVersion {
    release: [u64; 3],
    stable: bool,
    prerelease: Vec<PrereleaseIdentifier>,
}

pub(crate) fn parse_cli_version(label: &str) -> Option<CliVersion> {
    if label.is_empty() || label.chars().any(char::is_whitespace) {
        return None;
    }
    let label = label.split_once('+').map_or(label, |(version, _)| version);
    let (release, prerelease) = label
        .split_once('-')
        .map_or((label, None), |(release, token)| (release, Some(token)));
    let mut fields = release.split('.');
    let release = [
        fields.next()?.parse().ok()?,
        fields.next()?.parse().ok()?,
        fields.next()?.parse().ok()?,
    ];
    if fields.next().is_some() {
        return None;
    }
    let mut identifiers = Vec::new();
    if let Some(prerelease) = prerelease {
        for identifier in prerelease.split('.') {
            if identifier.is_empty()
                || !identifier
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            {
                return None;
            }
            identifiers.push(if identifier.bytes().all(|byte| byte.is_ascii_digit()) {
                PrereleaseIdentifier::Number(identifier.parse().ok()?)
            } else {
                PrereleaseIdentifier::Label(identifier.to_owned())
            });
        }
    }
    Some(CliVersion {
        release,
        stable: prerelease.is_none(),
        prerelease: identifiers,
    })
}

pub(crate) fn isolated_version_output(
    path: &Path,
    directory: &Path,
    deadline: Instant,
    preserve_path: bool,
) -> Option<String> {
    const MAX_VERSION_OUTPUT: usize = 256;
    fs::create_dir(directory).ok()?;
    let output = directory.join("version.txt");
    let mut command = Command::new(path);
    command
        .arg("--version")
        .current_dir(directory)
        .env_clear()
        .env("HOME", directory)
        .env("CODEX_HOME", directory.join("config"))
        .env("TMPDIR", directory)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(File::create(&output).ok()?);
    if preserve_path {
        // A manually chosen launcher may require a system-installed interpreter.
        if let Some(path) = std::env::var_os("PATH") {
            command.env("PATH", path);
        }
    }
    #[cfg(windows)]
    {
        if let Some(system_root) = std::env::var_os("SystemRoot") {
            command.env("SystemRoot", system_root);
        }
        command
            .env("USERPROFILE", directory)
            .env("APPDATA", directory.join("config"))
            .env("LOCALAPPDATA", directory.join("data"))
            .env("TEMP", directory)
            .env("TMP", directory);
    }
    if !run_until(&mut command, deadline)?.success() {
        return None;
    }
    let mut stdout = String::new();
    File::open(output)
        .ok()?
        .take((MAX_VERSION_OUTPUT + 1) as u64)
        .read_to_string(&mut stdout)
        .ok()?;
    (stdout.len() <= MAX_VERSION_OUTPUT).then_some(stdout)
}

pub(crate) fn run_until(command: &mut Command, deadline: Instant) -> Option<ExitStatus> {
    if Instant::now() >= deadline {
        return None;
    }
    let mut child = command.spawn().ok()?;
    let status = wait_until(&mut child, deadline);
    if status.is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
    status
}

fn wait_until(child: &mut Child, deadline: Instant) -> Option<ExitStatus> {
    loop {
        if let Some(status) = child.try_wait().ok()? {
            return Some(status);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return None;
        }
        thread::sleep(remaining.min(Duration::from_millis(10)));
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{
        executable, isolated_version_output, parse_cli_version, run_until, CliVersion, FileIdentity,
    };
    use crate::storyboard_jobs::TaskDirectory;
    use std::collections::HashSet;
    use std::ffi::{OsStr, OsString};
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::sync::Mutex;
    use std::thread;
    use std::time::{Duration, Instant};

    #[cfg(test)]
    use std::fs;

    const MAX_CANDIDATES: usize = 8;
    const DISCOVERY_LIMIT: Duration = Duration::from_secs(5);
    const CACHE_DURATION: Duration = Duration::from_secs(300);
    const EMPTY_CACHE_DURATION: Duration = Duration::from_secs(10);

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Source {
        DesktopRuntime,
        Installed,
        SearchPath,
    }

    #[derive(Debug, PartialEq, Eq)]
    struct Candidate {
        path: PathBuf,
        source: Source,
        identity: FileIdentity,
    }

    type CodexVersion = CliVersion;
    struct Discovery {
        candidates: Vec<Candidate>,
        ordered: Vec<PathBuf>,
        expires: Instant,
    }

    static DISCOVERY: Mutex<Option<Discovery>> = Mutex::new(None);

    pub(super) fn discover(
        home: Option<&Path>,
        runtime: Option<OsString>,
        search_path: Option<&OsStr>,
    ) -> Vec<PathBuf> {
        let candidates = collect_candidates(candidate_locations(home, runtime, search_path));
        let mut cache = DISCOVERY
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(discovery) = cache.as_ref() {
            if discovery.candidates == candidates && discovery.expires > Instant::now() {
                return discovery.ordered.clone();
            }
        }
        let ordered = probe_installations(&candidates);
        let lifetime = if ordered.len() < candidates.len() {
            EMPTY_CACHE_DURATION
        } else {
            CACHE_DURATION
        };
        *cache = Some(Discovery {
            candidates,
            ordered: ordered.clone(),
            expires: Instant::now() + lifetime,
        });
        ordered
    }

    fn candidate_locations(
        home: Option<&Path>,
        runtime: Option<OsString>,
        path: Option<&OsStr>,
    ) -> Vec<(PathBuf, Source)> {
        let mut paths = Vec::new();
        if let Some(runtime) = runtime.map(PathBuf::from).filter(|path| path.is_absolute()) {
            paths.push((runtime, Source::DesktopRuntime));
        }
        if let Some(home) = home {
            paths.push((home.join(".local/bin").join("codex"), Source::Installed));
            paths.push((
                home.join(".codex/packages/standalone/current/bin")
                    .join("codex"),
                Source::Installed,
            ));
        }
        for root in std::iter::once(PathBuf::from("/Applications"))
            .chain(home.map(|home| home.join("Applications")))
        {
            for app in ["ChatGPT.app", "Codex.app"] {
                let resources = root.join(app).join("Contents/Resources");
                paths.push((
                    resources.join("codex-cli/CodexCLI.app/Contents/MacOS/codex"),
                    Source::Installed,
                ));
                paths.push((resources.join("codex"), Source::Installed));
            }
        }
        paths.push((PathBuf::from("/opt/homebrew/bin/codex"), Source::Installed));
        paths.push((PathBuf::from("/usr/local/bin/codex"), Source::Installed));
        if let Some(path) = path {
            paths.extend(
                std::env::split_paths(path)
                    .take(64)
                    .filter(|directory| directory.is_absolute())
                    .map(|directory| (directory.join("codex"), Source::SearchPath)),
            );
        }
        paths
    }

    fn collect_candidates(locations: Vec<(PathBuf, Source)>) -> Vec<Candidate> {
        let mut seen = HashSet::new();
        locations
            .into_iter()
            .filter_map(|(requested, source)| {
                let (path, metadata) = executable(&requested)?;
                let (path, metadata) = if path.ends_with("codex-cli/bin/codex") {
                    // Resolve the vendor launcher to its sibling Mach-O before validation. The shell script
                    // does not participate, including when the PATH entry was a symlink to the launcher.
                    let embedded = path
                        .parent()?
                        .parent()?
                        .join("CodexCLI.app/Contents/MacOS/codex");
                    executable(&embedded).unwrap_or((path, metadata))
                } else {
                    (path, metadata)
                };
                seen.insert(path.clone()).then_some(Candidate {
                    path,
                    source,
                    identity: metadata.into(),
                })
            })
            .take(MAX_CANDIDATES)
            .collect()
    }

    fn trusted(candidate: &Candidate, deadline: Instant) -> bool {
        // Both distributions ship this identifier under the same verified OpenAI Developer ID team.
        const REQUIREMENT: &str = "anchor apple generic and certificate leaf[subject.OU] = \"2DC432GLL2\" and (identifier \"codex\" or identifier \"com.openai.codex\")";
        let mut command = Command::new("/usr/bin/codesign");
        command
            .args(["--verify", "--strict"])
            .arg(format!("-R={REQUIREMENT}"))
            .arg(&candidate.path)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        run_until(&mut command, deadline).is_some_and(|status| status.success())
    }

    fn parse_version(output: &str) -> Option<CodexVersion> {
        parse_cli_version(output.trim().strip_prefix("codex-cli ")?)
    }

    fn probe_installations(candidates: &[Candidate]) -> Vec<PathBuf> {
        if candidates.is_empty() {
            return Vec::new();
        }
        let Ok(directory) = TaskDirectory::create() else {
            return Vec::new();
        };
        let deadline = Instant::now() + DISCOVERY_LIMIT;
        let versions = thread::scope(|scope| {
            candidates
                .iter()
                .enumerate()
                .map(|(index, candidate)| {
                    let isolated = directory.path().join(index.to_string());
                    scope.spawn(move || -> Option<(usize, CodexVersion)> {
                        if !trusted(candidate, deadline) {
                            return None;
                        }
                        let version = isolated_version(&candidate.path, &isolated, deadline)?;
                        let current = candidate.path.metadata().ok()?;
                        (FileIdentity::from(current) == candidate.identity)
                            .then_some((index, version))
                    })
                })
                .collect::<Vec<_>>()
                .into_iter()
                .filter_map(|probe| probe.join().ok().flatten())
                .collect::<Vec<_>>()
        });
        order_installations(candidates, versions)
    }

    fn order_installations(
        candidates: &[Candidate],
        mut versions: Vec<(usize, CodexVersion)>,
    ) -> Vec<PathBuf> {
        versions.sort_by(|(index_a, a), (index_b, b)| b.cmp(a).then(index_a.cmp(index_b)));
        versions
            .into_iter()
            .map(|(index, version)| {
                let candidate = &candidates[index];
                log::debug!(
                    "Verified Codex executable {} with version {:?}",
                    candidate.path.display(),
                    version
                );
                candidate.path.clone()
            })
            .collect()
    }

    fn isolated_version(path: &Path, directory: &Path, deadline: Instant) -> Option<CodexVersion> {
        parse_version(&isolated_version_output(path, directory, deadline, false)?)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn version(v: &str) -> CodexVersion {
            parse_version(&format!("codex-cli {v}\n")).unwrap()
        }

        #[test]
        fn sorts_signed_desktop_prereleases_semantically() {
            assert!(version("0.178.0-alpha.5") > version("0.156.0"));
            assert!(version("0.178.0-alpha.10") > version("0.178.0-alpha.5"));
            assert!(version("0.178.0") > version("0.178.0-rc.1"));
            assert_eq!(version("0.178.1+build.9"), version("0.178.1"));
            assert!(parse_version("codex-cli test-version").is_none());
            assert!(parse_version("codex-cli 0.178.0alpha").is_none());
        }

        #[test]
        fn removes_aliases_and_keeps_runtime_precedence_only_for_a_version_tie() {
            use std::os::unix::fs::{symlink, PermissionsExt};
            let directory = TaskDirectory::create().unwrap();
            let standalone = directory.path().join("standalone-codex");
            let app = directory.path().join("app-codex");
            let alias = directory.path().join("alias");
            for path in [&standalone, &app] {
                fs::write(path, b"fixture").unwrap();
                fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
            }
            symlink(&app, &alias).unwrap();
            let inputs = collect_candidates(vec![
                (alias, Source::DesktopRuntime),
                (standalone.clone(), Source::Installed),
                (app.clone(), Source::SearchPath),
            ]);
            assert_eq!(inputs.len(), 2);
            assert_eq!(
                order_installations(
                    &inputs,
                    vec![(0, version("0.178.0-alpha.5")), (1, version("0.156.0"))]
                ),
                vec![app.clone(), standalone.clone()]
            );
            assert_eq!(
                order_installations(
                    &inputs,
                    vec![(0, version("0.156.0")), (1, version("0.178.0"))]
                ),
                vec![standalone.clone(), app.clone()]
            );
            assert_eq!(
                order_installations(
                    &inputs,
                    vec![(0, version("0.178.0")), (1, version("0.178.0"))]
                ),
                vec![app, standalone]
            );
        }

        #[test]
        fn finder_candidates_include_the_packaged_cli_without_runtime_or_path() {
            let locations = candidate_locations(None, None, Some(OsStr::new("/usr/bin:/bin")));
            let expected = PathBuf::from("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
            assert!(locations.contains(&(expected, Source::Installed)));
        }

        #[test]
        fn follows_a_path_symlink_to_the_desktop_launchers_sibling_binary() {
            use std::os::unix::fs::{symlink, PermissionsExt};
            let fixture = TaskDirectory::create().unwrap();
            let package = fixture
                .path()
                .join("ChatGPT.app/Contents/Resources/codex-cli");
            let launcher = package.join("bin/codex");
            let signed_location = package.join("CodexCLI.app/Contents/MacOS/codex");
            for path in [&launcher, &signed_location] {
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(path, b"fixture").unwrap();
                fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
            }
            let alias = fixture.path().join("local-codex");
            symlink(&launcher, &alias).unwrap();
            let candidates = collect_candidates(vec![
                (alias, Source::SearchPath),
                (signed_location.clone(), Source::Installed),
            ]);
            assert_eq!(candidates.len(), 1);
            assert_eq!(candidates[0].path, signed_location);
        }

        #[test]
        fn stops_a_hung_version_probe() {
            let mut command = Command::new("/bin/sh");
            command
                .args(["-c", "while :; do :; done"])
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let start = Instant::now();
            assert!(run_until(&mut command, start + Duration::from_millis(50)).is_none());
            assert!(start.elapsed() < Duration::from_secs(1));
        }

        #[test]
        #[ignore = "verifies real installed official binaries and requires macOS trust services"]
        fn live_desktop_installation_outranks_an_older_cli() {
            let ordered = super::super::codex_candidates();
            let selected = ordered.first().expect("no verified Codex executable");
            let probe = TaskDirectory::create().unwrap();
            let primary_version = isolated_version(
                selected,
                &probe.path().join("selected"),
                Instant::now() + DISCOVERY_LIMIT,
            )
            .unwrap();
            assert!(primary_version >= version("0.171.0"));
            println!("Selected {} ({primary_version:?})", selected.display());
        }
    }
}
