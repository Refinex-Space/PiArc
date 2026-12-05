//! Authorized directory objects (ADR-0036). Canonical spelling is used for policy and
//! display; opening and publishing use descriptors and one non-link component at a time.

use std::ffi::OsStr;
use std::fs::File;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use cap_fs_ext::{DirExt, FollowSymlinks, MetadataExt, OpenOptionsFollowExt};
use cap_std::fs::{Dir, Metadata, OpenOptions};

use crate::{Error, Result, display};

/// The deepest existing directory at a canonical target when authority is acquired.
/// Holding its descriptor prevents reuse of its identity while this grant is live.
#[derive(Clone, Debug)]
pub struct DirectoryBinding {
    path: PathBuf,
    dir: Arc<Dir>,
    identity: (u64, u64),
}

impl PartialEq for DirectoryBinding {
    fn eq(&self, other: &Self) -> bool {
        self.path == other.path && self.identity == other.identity
    }
}

impl Eq for DirectoryBinding {}

fn normal(component: Component<'_>) -> io::Result<&OsStr> {
    match component {
        Component::Normal(name) => Ok(name),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected a canonical component",
        )),
    }
}

fn changed() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "the authorized directory changed",
    )
}

fn is_redirect(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use cap_std::fs::MetadataExt as WindowsMetadataExt;
        // Reparse points include junctions and filesystem-specific tags, in addition to links.
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        WindowsMetadataExt::file_attributes(metadata) & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    metadata.file_type().is_symlink()
}

/// cap-primitives 4.0.3 derives ambient paths for a few Windows operations. Its verbatim
/// prefix conversion loses the root of a UNC share. Keep the canonical UNC/drive spelling
/// and hold every directory from the volume root without delete sharing through the call.
#[cfg(windows)]
pub(crate) fn with_pinned_windows_path<T>(
    expected: &Dir,
    canonical: &Path,
    op: impl FnOnce(&Path) -> io::Result<T>,
) -> io::Result<T> {
    let root = canonical
        .ancestors()
        .last()
        .filter(|_| canonical.is_absolute())
        .ok_or_else(changed)?;
    let mut handles = vec![Dir::open_ambient_dir(root, cap_std::ambient_authority())?];
    for part in canonical
        .strip_prefix(root)
        .map_err(|_| changed())?
        .components()
    {
        let parent = handles.last().ok_or_else(changed)?;
        let dir = parent.open_dir_nofollow(normal(part)?)?;
        if is_redirect(&dir.dir_metadata()?) {
            return Err(changed());
        }
        handles.push(dir);
    }
    let held = handles.last().ok_or_else(changed)?.dir_metadata()?;
    let want = expected.dir_metadata()?;
    if (held.dev(), held.ino()) != (want.dev(), want.ino()) || held.ino() == 0 {
        return Err(changed());
    }
    op(canonical)
}

impl DirectoryBinding {
    /// Pin the canonical target's directory (or its nearest existing ancestor).
    ///
    /// # Errors
    /// The target is not canonical, a component cannot be inspected or its identity changed.
    pub fn capture(canonical: &Path) -> Result<Self> {
        let root = canonical
            .ancestors()
            .last()
            .filter(|p| p.has_root())
            .ok_or_else(|| {
                Error::coded(canonical, "EINVAL", "expected an absolute canonical path")
            })?;
        let dir = Dir::open_ambient_dir(root, cap_std::ambient_authority())
            .map_err(|e| Error::io(root, e))?;
        let base = Self::new(root.to_owned(), dir).map_err(|e| Error::io(root, e))?;
        base.descend(canonical).map_err(|e| Error::io(canonical, e))
    }

    /// Binds an existing directory without following links and confirms its identity.
    ///
    /// # Errors
    /// Returns an error when the canonical directory cannot be bound.
    pub fn existing_directory(canonical: &Path) -> Result<Self> {
        let binding = Self::capture(canonical)?;
        if binding.path != canonical {
            return Err(Error::coded(
                canonical,
                "ENOTDIR",
                "expected an existing directory",
            ));
        }
        binding.verify()?;
        Ok(binding)
    }

    /// Filesystem device and file index of this bound directory.
    #[must_use]
    pub fn identity(&self) -> (u64, u64) {
        self.identity
    }

    fn new(path: PathBuf, dir: Dir) -> io::Result<Self> {
        let m = dir.dir_metadata()?;
        if is_redirect(&m) {
            return Err(changed());
        }
        Ok(Self {
            path,
            identity: (m.dev(), m.ino()),
            dir: Arc::new(dir),
        })
    }

    fn descend(&self, target: &Path) -> io::Result<Self> {
        let suffix = target.strip_prefix(&self.path).map_err(|_| changed())?;
        let mut current = self.clone();
        for part in suffix.components() {
            let name = normal(part)?;
            match current.dir.symlink_metadata(name) {
                Ok(m) if is_redirect(&m) => return Err(changed()),
                Ok(m) if m.is_dir() => {
                    let child = current.dir.open_dir_nofollow(name)?;
                    current = Self::new(current.path.join(name), child)?;
                }
                Ok(_) => break,
                Err(e) if e.kind() == io::ErrorKind::NotFound => break,
                Err(e) => return Err(e),
            }
        }
        Ok(current)
    }

    /// Confirm that the original location still denotes this directory object.
    ///
    /// # Errors
    /// The directory moved, was replaced, or can no longer be identified.
    pub fn verify(&self) -> Result<()> {
        self.verify_io().map_err(|_| Error::ApprovalMismatch {
            path: display(&self.path),
        })
    }

    pub(crate) fn verify_io(&self) -> io::Result<()> {
        // This lookup only checks identity. It never supplies an I/O handle.
        // Also reject a link back to the moved directory under its old name.
        if std::fs::canonicalize(&self.path)? != self.path {
            return Err(changed());
        }
        let current =
            Dir::open_ambient_dir(&self.path, cap_std::ambient_authority())?.dir_metadata()?;
        if current.ino() == 0 || (current.dev(), current.ino()) != self.identity {
            return Err(changed());
        }
        Ok(())
    }

    /// Canonical location whose identity is held by this binding.
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn bind(&self, target: &Path) -> Result<BoundPath> {
        self.verify()?;
        let directory = self.descend(target).map_err(|e| Error::io(target, e))?;
        Ok(BoundPath {
            path: target.to_owned(),
            directory,
        })
    }

    /// Enumerate members through the retained directory handle.
    ///
    /// # Errors
    /// The directory was moved or cannot be enumerated.
    pub fn entries(&self) -> Result<cap_std::fs::ReadDir> {
        self.verify()?;
        self.dir.entries().map_err(|e| Error::io(&self.path, e))
    }

    /// Open an approved regular file, relative to this retained directory.
    ///
    /// # Errors
    /// The target lies outside the binding, the directory changed, or the file cannot be read.
    pub fn open_file(&self, canonical: &Path) -> Result<File> {
        self.bind(canonical)?.open_file()
    }
}

/// Open one regular entry of an already-authorized directory, never following a replacement link.
pub(crate) fn open_regular_at(dir: &Dir, name: &OsStr) -> io::Result<File> {
    if Path::new(name).file_name() != Some(name) {
        return Err(changed());
    }
    let observed = dir.symlink_metadata(name)?;
    if is_redirect(&observed) || !observed.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected a regular file",
        ));
    }
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_fs_ext::OpenOptionsSyncExt as _;
        // The directory entry can change between stat and open. Never wait for a FIFO writer.
        options.nonblock(true);
    }
    let file = dir.open_with(name, &options)?;
    let metadata = file.metadata()?;
    if is_redirect(&metadata) || !metadata.is_file() {
        return Err(changed());
    }
    Ok(file.into_std())
}

/// One checked target, paired with its nearest existing directory.
pub(crate) struct BoundPath {
    path: PathBuf,
    directory: DirectoryBinding,
}

impl BoundPath {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn verify(&self) -> Result<()> {
        self.directory.verify()
    }

    pub(crate) fn verify_io(&self) -> io::Result<()> {
        self.directory.verify_io()
    }

    pub(crate) fn open_dir(&self) -> Result<Dir> {
        self.verify()?;
        if self.path != self.directory.path {
            return Err(Error::coded(&self.path, "ENOTDIR", "not a directory"));
        }
        self.directory
            .dir
            .try_clone()
            .map_err(|e| Error::io(&self.path, e))
    }

    pub(crate) fn metadata(&self) -> Result<Metadata> {
        self.verify()?;
        if self.directory.path == self.path {
            return self
                .directory
                .dir
                .dir_metadata()
                .map_err(|e| Error::io(&self.path, e));
        }
        let (parent, name) = self.parent()?;
        let m = parent
            .symlink_metadata(name)
            .map_err(|e| Error::io(&self.path, e))?;
        if is_redirect(&m) {
            return Err(Error::ApprovalMismatch {
                path: display(&self.path),
            });
        }
        Ok(m)
    }

    pub(crate) fn open_file(&self) -> Result<File> {
        self.verify()?;
        let (parent, name) = self.parent()?;
        let file = open_regular_at(parent, name).map_err(|e| Error::io(&self.path, e))?;
        self.verify()?;
        Ok(file)
    }

    pub(crate) fn parent(&self) -> Result<(&Dir, &OsStr)> {
        if self.directory.path == self.path {
            return Err(Error::coded(&self.path, "EISDIR", "is a directory"));
        }
        if self.path.parent() != Some(self.directory.path.as_path()) {
            return Err(Error::NotFound {
                path: display(self.path.parent().unwrap_or(&self.path)),
            });
        }
        let name = self
            .path
            .file_name()
            .ok_or_else(|| Error::coded(&self.path, "EINVAL", "missing file name"))?;
        Ok((&self.directory.dir, name))
    }

    /// Removes the regular file at the target (a rewind deleting a file the session created).
    pub(crate) fn remove_file(&self) -> Result<()> {
        self.verify()?;
        let (parent, name) = self.parent()?;
        let m = parent
            .symlink_metadata(name)
            .map_err(|e| Error::io(&self.path, e))?;
        if is_redirect(&m) || !m.is_file() {
            return Err(Error::coded(&self.path, "EISDIR", "not a regular file"));
        }
        #[cfg(windows)]
        let removed = with_pinned_windows_path(parent, &self.directory.path, |p| {
            std::fs::remove_file(p.join(name))
        });
        #[cfg(not(windows))]
        let removed = parent.remove_file(name);
        removed.map_err(|e| Error::io(&self.path, e))?;
        self.verify()
    }

    pub(crate) fn mkdir(&self) -> Result<bool> {
        self.verify()?;
        let mut dir = self
            .directory
            .dir
            .try_clone()
            .map_err(|e| Error::io(&self.path, e))?;
        let mut created = false;
        #[cfg(windows)]
        let mut path = self.directory.path.clone();
        let suffix =
            self.path
                .strip_prefix(&self.directory.path)
                .map_err(|_| Error::ApprovalMismatch {
                    path: display(&self.path),
                })?;
        for part in suffix.components() {
            let name = normal(part).map_err(|e| Error::io(&self.path, e))?;
            #[cfg(windows)]
            let making =
                with_pinned_windows_path(&dir, &path, |p| std::fs::create_dir(p.join(name)));
            #[cfg(not(windows))]
            let making = dir.create_dir(name);
            match making {
                Ok(()) => created = true,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(Error::io(&self.path, e)),
            }
            #[cfg(windows)]
            path.push(name);
            dir = dir
                .open_dir_nofollow(name)
                .map_err(|e| Error::io(&self.path, e))?;
        }
        self.verify()?;
        Ok(created)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::testing::TempTree;

    #[test]
    fn a_non_regular_input_is_refused_without_waiting_for_a_writer() {
        use std::sync::mpsc;
        use std::time::Duration;
        let tree = TempTree::new("fifo-type");
        let path = tree.path("stream");
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&path)
                .status()
                .expect("make fixture")
                .success()
        );
        let canonical = path.canonicalize().expect("fixture");
        let binding = DirectoryBinding::capture(&canonical).expect("bind");
        let (send, recv) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            let error = binding.open_file(&canonical).expect_err("special input");
            send.send(error).expect("receiver");
        });
        let answer = recv.recv_timeout(Duration::from_secs(2));
        if answer.is_err() {
            // Release an incorrectly blocking reader so the failure cannot strand a test thread.
            drop(
                std::fs::OpenOptions::new()
                    .write(true)
                    .open(path)
                    .expect("release reader"),
            );
        }
        worker.join().expect("reader exited");
        assert!(answer.is_ok(), "opening a FIFO waited for a writer");
    }
}

/// A snapshot of Git's empty-template output in an exclusively created Core directory.
/// Retaining the parent permits a directory rename on Windows.
pub struct GitMetadataStage {
    parent: DirectoryBinding,
    metadata_id: (u64, u64),
    head: Vec<u8>,
    config: Vec<u8>,
}

fn git_stage_file(dir: &Dir, name: &str) -> io::Result<Vec<u8>> {
    use std::io::Read as _;
    let file = open_regular_at(dir, OsStr::new(name))?;
    let mut bytes = Vec::new();
    file.take(16 * 1024 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > 16 * 1024 {
        return Err(changed());
    }
    Ok(bytes)
}

fn exact_git_members(dir: &Dir, files: &[&str], directories: &[&str]) -> io::Result<()> {
    let mut found = 0;
    for item in dir.entries()? {
        let name = item?.file_name();
        let metadata = dir.symlink_metadata(&name)?;
        let kind = metadata.file_type();
        if is_redirect(&metadata)
            || !(kind.is_file() && files.iter().any(|n| name == *n)
                || kind.is_dir() && directories.iter().any(|n| name == *n))
        {
            return Err(changed());
        }
        found += 1;
    }
    if found != files.len() + directories.len() {
        return Err(changed());
    }
    Ok(())
}

impl GitMetadataStage {
    /// Capture the filesystem identity and generated files before any publication delay.
    ///
    /// # Errors
    /// Private Git staging is missing, replaced or unreadable.
    pub fn capture(private: &Path) -> Result<Self> {
        let canonical = std::fs::canonicalize(private).map_err(|e| Error::io(private, e))?;
        let parent = DirectoryBinding::existing_directory(&canonical)?;
        let git = parent
            .dir
            .open_dir_nofollow(".git")
            .map_err(|e| Error::io(private, e))?;
        let metadata = git.dir_metadata().map_err(|e| Error::io(private, e))?;
        let head = git_stage_file(&git, "HEAD").map_err(|e| Error::io(private, e))?;
        let config = git_stage_file(&git, "config").map_err(|e| Error::io(private, e))?;
        Ok(Self {
            parent,
            metadata_id: (metadata.dev(), metadata.ino()),
            head,
            config,
        })
    }

    fn matches(&self, git: &Dir) -> io::Result<()> {
        let meta = git.dir_metadata()?;
        if (meta.dev(), meta.ino()) != self.metadata_id {
            return Err(changed());
        }
        self.check_contents(git)
    }

    fn check_contents(&self, git: &Dir) -> io::Result<()> {
        exact_git_members(git, &["HEAD", "config"], &["objects", "refs"])?;
        for (name, child_names) in [("objects", ["info", "pack"]), ("refs", ["heads", "tags"])] {
            let parent = git.open_dir_nofollow(name)?;
            exact_git_members(&parent, &[], &child_names)?;
            for child in child_names {
                exact_git_members(&parent.open_dir_nofollow(child)?, &[], &[])?;
            }
        }
        if git_stage_file(git, "HEAD")? != self.head
            || git_stage_file(git, "config")? != self.config
        {
            return Err(changed());
        }
        Ok(())
    }

    /// Remove only the files and empty directories positively attributed to this private stage.
    /// A replacement or extra user entry survives. No recursive deletion follows a pathname.
    ///
    /// # Errors
    /// An unexpected entry, replacement or failure requires inspection of the private staging.
    pub fn cleanup(self) -> Result<()> {
        let clean = || -> io::Result<()> {
            self.parent.verify_io()?;
            match self.parent.dir.open_dir_nofollow(".git") {
                Ok(git) => {
                    self.matches(&git)?;
                    for name in ["HEAD", "config"] {
                        git.remove_file(name)?;
                    }
                    for name in [
                        "objects/info",
                        "objects/pack",
                        "refs/heads",
                        "refs/tags",
                        "objects",
                        "refs",
                    ] {
                        git.remove_dir(name)?;
                    }
                    git.remove_open_dir()?;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
            Ok(())
        };
        clean().map_err(|e| Error::io(&self.parent.path, e))?;
        self.parent.verify()?;
        Arc::try_unwrap(self.parent.dir)
            .map_err(|_| Error::coded(&self.parent.path, "EBUSY", "staging is still open"))?
            .remove_open_dir()
            .map_err(|e| Error::io(&self.parent.path, e))
    }
}

impl DirectoryBinding {
    /// Publish the real Git metadata with an OS no-replace rename into the pinned checkout.
    /// A different volume needs a same-volume copy first. Only fresh staging entries are
    /// touched; an externally modified staging directory is left for inspection on failure.
    ///
    /// # Errors
    /// Either root changed, the destination already exists, or the filesystem cannot perform
    /// an exclusive rename. No existing destination is replaced, including an empty directory.
    pub fn create_git_metadata(&self, stage: &GitMetadataStage, staging_name: &str) -> Result<()> {
        if Path::new(staging_name).file_name() != Some(OsStr::new(staging_name)) {
            return Err(Error::coded(
                &self.path,
                "EINVAL",
                "invalid preparation staging name",
            ));
        }
        let source = &stage.parent;
        let metadata = source
            .dir
            .open_dir_nofollow(".git")
            .map_err(|e| Error::io(&source.path, e))?;
        stage
            .matches(&metadata)
            .map_err(|e| Error::io(&source.path, e))?;
        drop(metadata);
        let target = self.path.join(".git");
        self.verify()?;
        // Publish a fresh copy of just Git's observed bytes. Even a late addition to the
        // original private directory never gets moved into the developer's checkout.
        let location = if self.identity.0 == source.identity.0 {
            source
        } else {
            self
        };
        let publish = || -> io::Result<()> {
            location.copy_git_stage(stage, staging_name)?;
            let checked = location.dir.open_dir_nofollow(staging_name)?;
            stage.check_contents(&checked)?;
            drop(checked);
            self.publish_new(location, staging_name, ".git")
        };
        publish().map_err(|e| Error::io(&target, e))?;
        self.verify()
    }

    #[cfg(unix)]
    fn publish_new(&self, source: &Self, name: &str, target: &str) -> io::Result<()> {
        self.verify_io()?;
        source.verify_io()?;
        rustix::fs::renameat_with(
            &*source.dir,
            name,
            &*self.dir,
            target,
            rustix::fs::RenameFlags::NOREPLACE,
        )?;
        Ok(())
    }

    #[cfg(windows)]
    fn publish_new(&self, source: &Self, name: &str, target: &str) -> io::Result<()> {
        with_pinned_windows_path(&self.dir, &self.path, |to| {
            with_pinned_windows_path(&source.dir, &source.path, |from| {
                renamore::rename_exclusive(from.join(name), to.join(target))
            })
        })
    }

    fn copy_git_stage(&self, source: &GitMetadataStage, stage: &str) -> io::Result<()> {
        use std::io::Write as _;

        self.dir.create_dir(stage)?;
        let metadata = self.dir.open_dir_nofollow(stage)?;
        for (parent, children) in [("objects", ["info", "pack"]), ("refs", ["heads", "tags"])] {
            metadata.create_dir(parent)?;
            let dir = metadata.open_dir_nofollow(parent)?;
            for child in children {
                dir.create_dir(child)?;
            }
        }
        for (name, bytes) in [("config", &source.config), ("HEAD", &source.head)] {
            let mut options = OpenOptions::new();
            options
                .write(true)
                .create_new(true)
                .follow(FollowSymlinks::No);
            metadata.open_with(name, &options)?.write_all(bytes)?;
        }
        Ok(())
    }
}

/// Directory-relative operations on a single, product-selected staging member.
impl DirectoryBinding {
    fn component(&self, name: &str) -> Result<()> {
        if !matches!(Path::new(name).components().next(), Some(Component::Normal(n)) if n == name) {
            return Err(Error::coded(&self.path, "EINVAL", "invalid staging member"));
        }
        self.verify()
    }

    /// Create a directory exclusively or open an existing non-link container when allowed.
    ///
    /// # Errors
    /// A component changed, was occupied or could not be created.
    pub fn private_child(&self, name: &str, existing: bool) -> Result<Self> {
        self.component(name)?;
        let path = self.path.join(name);
        let opts = cap_std::fs::DirBuilder::new();
        #[cfg(unix)]
        let opts = {
            use cap_std::fs::DirBuilderExt as _;
            let mut opts = opts;
            opts.mode(0o700);
            opts
        };
        let result = self.dir.create_dir_with(name, &opts);
        if let Err(error) = result
            && !(existing && error.kind() == io::ErrorKind::AlreadyExists)
        {
            return Err(Error::io(&path, error));
        }
        let dir = self
            .dir
            .open_dir_nofollow(name)
            .map_err(|e| Error::io(&path, e))?;
        Self::new(path.clone(), dir).map_err(|e| Error::io(&path, e))
    }

    /// Reserve an empty regular file and retain its handle through the transfer.
    ///
    /// # Errors
    /// The name exists or the bound location changed.
    pub fn new_private_file(&self, name: &str) -> Result<File> {
        self.component(name)?;
        let mut options = OpenOptions::new();
        options
            .read(true)
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        self.dir
            .open_with(name, &options)
            .map(cap_std::fs::File::into_std)
            .map_err(|e| Error::io(&self.path.join(name), e))
    }

    /// Read the device and file index from an open handle, including on Windows.
    ///
    /// # Errors
    /// The handle is not an identifiable regular file.
    pub fn file_id(file: &File) -> io::Result<(u64, u64)> {
        let meta = cap_std::fs::Metadata::from_file(file)?;
        if !meta.is_file() || meta.ino() == 0 {
            return Err(changed());
        }
        Ok((meta.dev(), meta.ino()))
    }

    /// Remove only the regular file with the recorded identity. Missing files are already clean.
    ///
    /// # Errors
    /// The location or file changed.
    pub fn remove_owned_file(&self, name: &str, id: (u64, u64)) -> Result<()> {
        self.component(name)?;
        let path = self.path.join(name);
        match self.dir.symlink_metadata(name) {
            Ok(m) if !is_redirect(&m) && m.is_file() && (m.dev(), m.ino()) == id => {
                self.dir.remove_file(name).map_err(|e| Error::io(&path, e))
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            _ => Err(Error::io(&path, changed())),
        }
    }

    /// Remove this directory only while it is still the bound object and empty.
    ///
    /// # Errors
    /// The directory moved, changed or still contains a file.
    pub fn remove_empty(self) -> Result<()> {
        self.verify()?;
        // Windows opens directories without delete sharing: removing through a clone fails
        // while the original handle is still open, so consume the last handle when possible.
        Arc::try_unwrap(self.dir)
            .or_else(|shared| shared.try_clone())
            .and_then(Dir::remove_open_dir)
            .map_err(|e| Error::io(&self.path, e))
    }

    /// Publish a completed content-addressed file inside this bound directory. An existing
    /// digest is returned to the caller for verification and is never replaced.
    ///
    /// # Errors
    /// The temporary file changed or exclusive publication failed.
    pub fn publish_digest(&self, name: &str, identity: (u64, u64), digest: &str) -> Result<bool> {
        use std::io::ErrorKind;
        self.component(name)?;
        if digest.len() != 64
            || !digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(Error::io(&self.path, changed()));
        }
        let source = self.path.join(name);
        let f = self.open_file(&source)?;
        if Self::file_id(&f).map_err(|e| Error::io(&source, e))? != identity {
            return Err(Error::io(&source, changed()));
        }
        drop(f);
        match self.publish_new(self, name, digest) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(false),
            Err(e) => Err(Error::io(&source, e)),
        }
    }

    /// Rename an identified child directory in place without replacing a concurrent writer.
    ///
    /// # Errors
    /// The binding or child changed, or the new name is occupied.
    pub fn rename_child_directory(&self, from: &str, to: &str, expected: (u64, u64)) -> Result<()> {
        self.component(from)?;
        self.component(to)?;
        let inspect = |name: &str| -> io::Result<(u64, u64)> {
            let meta = self.dir.symlink_metadata(name)?;
            if !meta.is_dir() || is_redirect(&meta) {
                return Err(changed());
            }
            Ok((meta.dev(), meta.ino()))
        };
        let run = || -> io::Result<()> {
            if inspect(from)? != expected {
                return Err(changed());
            }
            self.publish_new(self, from, to)?;
            if inspect(to)? != expected {
                self.publish_new(self, to, from)?;
                return Err(changed());
            }
            Ok(())
        };
        run().map_err(|e| Error::io(&self.path.join(to), e))
    }

    /// Remove a private staging tree via its open directory, after checking its identity.
    ///
    /// # Errors
    /// The binding changed or its contents cannot be removed.
    pub fn remove_private_tree(self) -> Result<()> {
        self.verify()?;
        Arc::try_unwrap(self.dir)
            .or_else(|dir| dir.try_clone())
            .and_then(Dir::remove_open_dir_all)
            .map_err(|e| Error::io(&self.path, e))
    }

    /// Publish one identified member by exclusive rename into an already-bound same-volume directory.
    ///
    /// # Errors
    /// The source changed, destination exists or rename cannot be exclusive.
    pub fn publish_member(&self, source: &Self, name: &str, id: (u64, u64)) -> Result<()> {
        self.component(name)?;
        source.component(name)?;
        let path = source.path.join(name);
        let observed = source.open_file(&path)?;
        if Self::file_id(&observed).map_err(|e| Error::io(&path, e))? != id {
            return Err(Error::io(&path, changed()));
        }
        drop(observed);
        self.publish_new(source, name, name)
            .map_err(|e| Error::io(&self.path.join(name), e))
    }
}

#[cfg(test)]
mod staging_tests {
    use super::*;
    use crate::testing::TempTree;
    use std::io::Write as _;

    /// The private toolchain lifecycle: reserve two files, write and close them, optionally
    /// publish one, then remove only the recorded identities from a freshly bound stage.
    fn lifecycle(publish: bool) {
        let tree = TempTree::new(if publish {
            "stage-published"
        } else {
            "stage-failed"
        });
        tree.dir("data");
        let data = tree.path("data").canonicalize().expect("data directory");
        let base = DirectoryBinding::existing_directory(&data).expect("bind data");
        let parent = base.private_child("toolchains", true).expect("toolchains");
        let stage = parent.private_child(".stage-plan", false).expect("stage");
        let ids = ["archive", "member.exe"].map(|name| {
            let mut file = stage.new_private_file(name).expect("reserve");
            let id = DirectoryBinding::file_id(&file).expect("identity");
            file.write_all(name.as_bytes()).expect("write");
            id
        });
        let stage_id = stage.identity();
        if publish {
            let target = parent.private_child("key", false).expect("target");
            target
                .publish_member(&stage, "member.exe", ids[1])
                .expect("publish");
        }
        drop(stage);
        let location = data.join("toolchains").join(".stage-plan");
        let again = DirectoryBinding::existing_directory(&location).expect("rebind stage");
        assert_eq!(again.identity(), stage_id);
        again
            .remove_owned_file("archive", ids[0])
            .expect("remove the recorded archive");
        again
            .remove_owned_file("member.exe", ids[1])
            .expect("remove or skip the recorded member");
        again.remove_empty().expect("remove the empty stage");
        assert!(!location.exists());
        assert_eq!(
            std::fs::read(data.join("toolchains/key/member.exe")).ok(),
            publish.then(|| b"member.exe".to_vec())
        );
    }

    #[test]
    fn a_failed_stage_removes_only_its_recorded_files() {
        lifecycle(false);
    }

    #[test]
    fn a_published_stage_keeps_the_member_and_removes_the_rest() {
        lifecycle(true);
    }
}
