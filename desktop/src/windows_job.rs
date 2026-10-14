// A Job Object that kills the server, and the git processes it spawned, when
// this process dies. The server stops itself on the EOF of its stdin, but that
// needs the server to be alive enough to notice; the job is the OS's guarantee.
//
// The graceful stop (`sidecar::stop`) still runs first on a normal quit. The
// job only fires when the last handle to it closes, which for a handle this
// module never closes is the end of this process.

use std::os::windows::io::AsRawHandle;
use std::process::Child;
use std::ptr;
use std::sync::OnceLock;

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};

/// The job's handle, kept open for the life of the process.
struct Job(HANDLE);

// SAFETY: a job handle is a kernel object reference with no thread affinity,
// and it is never closed, so sharing it between threads is sound.
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

/// One job per process; `None` once creating it has failed, so that is logged once.
static JOB: OnceLock<Option<Job>> = OnceLock::new();

fn create() -> Result<Job, std::io::Error> {
    // SAFETY: null attributes and name are allowed: an unnamed job, default security.
    let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
    if handle.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: an all-zero value is a valid JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    // (plain integers and pointers; zero means "no limit" for every field).
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: `handle` is the job just created, and the pointer and size describe `info`.
    let set = unsafe {
        SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            ptr::from_ref(&info).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if set == 0 {
        // Without the flag the job would kill nothing; leaking one handle on this
        // path is harmless, and the process-wide job is not retried.
        return Err(std::io::Error::last_os_error());
    }
    Ok(Job(handle))
}

/// Puts `child` in the job. A failure is logged and otherwise ignored: the
/// stdin EOF still stops the server.
///
/// This runs just after the spawn, so a process the server started before it
/// would stay outside the job. The server starts none that early: it spawns git
/// only once it serves requests, and those inherit the job from the server.
pub fn assign(child: &Child) {
    let job = JOB.get_or_init(|| match create() {
        Ok(job) => Some(job),
        Err(err) => {
            log::warn!("could not create the server's job object: {err}");
            None
        }
    });
    let Some(job) = job else { return };
    // SAFETY: both handles are open: the job lives for the process, and `child`
    // owns its process handle for the duration of this call.
    if unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle()) } == 0 {
        log::warn!(
            "could not put the server in its job object: {}",
            std::io::Error::last_os_error()
        );
    }
}
