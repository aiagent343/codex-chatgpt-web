# Dedicated model-browser opening command (candidate only)

Status: source implementation and isolated IPC validation only. Not installed in
formal ae5585a. Do not send these switches to the old installation and infer
opening from its exit code.

The user explicitly requested that the supervisor open the product's dedicated
model browser, reserving only actual authentication/challenges for the human.
The formal version exposes opening only through renderer IPC; its recovery
methods check admission and do not launch a browser. No supported UI automation
execution tool was available in this session.

Candidate command: the existing packaged executable with
`--open-model-browser --model-browser-request-id=<fresh lowercase UUID v4>`.
The command forwards through Electron's existing single-instance mechanism. If
there is no existing owner it exits without constructing BrowserHost/runtime.
The receiving owner must be ready, outside recovery/smoke/shutdown and free of
current runtime operations/browser turns. Before opening, the command also reads
the fixed loopback Provider and Workbench health endpoints, requires the same
still-live child object held by RuntimeSupervisor and matching reported PID,
normal startup, and explicit zero activity/recovery/lease/orphan counts. Missing
values, transport errors and changed runtime generations reject before opening.
Browser/account readiness is NOT required by this preflight: opening is needed
precisely when the browser is not ready. It calls the same `openModelBrowser`
function as the ordinary button, retaining the existing host's admission checks.
No new HTTP endpoint, credential extraction, alternate browser controller,
business dispatch, authentication action, or second semantic Agent is added.

The owner records an exclusive claim before opening, and a separate result in
`userData/model-browser-open-requests`. An exit code only describes lock delivery;
it is never a readiness oracle. A missing result, error or claim-only state must
not be blindly replayed. `OPEN_CALL_RETURNED` means only that the existing opening
call returned; inspect actual process/page/readiness separately. A new request ID
is not authorization to bypass the browser host's UNKNOWN quarantine.

The command stays in-flight while awaiting the bounded health preflight, then
rechecks local availability before entering BrowserHost. A preflight failure is
recorded as `REJECTED_BEFORE_OPEN` with `openAttempted:false`; it is not a failed
Chrome launch. Once opening is attempted, failures remain `FAILED_OR_UNKNOWN`.
The health read is a point-in-time conflict check, NOT an atomic cross-process
quiescence lease or independent execution authority. BrowserHost retains its
own synchronous exclusion. The supervisor must not issue this command during an
independent business test, including gaps between model calls. No claim of
arbitrary concurrent task admission safety is made by these checks.

Evidence: `model-browser-open-entry-20260920-r1` in the supervision workspace.
Eight focused tests, startup syntax, 31 affected design/packaging checks passed.
Real Electron 41.7.1 IPC reached the original test owner once; the opening delegate
was fake and no Chrome or product service was started. Initial environment and
owner-exit test-harness failures are preserved, not reclassified as passes.

Additional evidence: `model-browser-open-admission-20260920-r1`. The old local
predicate accepted a synthetic active-Mission gap; that failed assertion is
preserved. The corrected command and idle preflight passed 15 focused tests,
including the changed existing command tests. A fresh real Electron fixture
loaded the exact command/admission modules from app.asar with `isPackaged:true`
and delivered the request to its existing owner once. Its health/runtime and
opening delegate were explicit fakes, with no BrowserHost, Chrome or service.
This is packaged transport evidence, NOT a full product/NSIS package.

Remaining: full release/install/recovery gates if deploying,
and actual dedicated BrowserHost opening/readiness. This command does not solve
the missing normal-UI task submission tool and must not replace the ordinary
input box with an internal dispatch. No formal service stop/hotpatch is allowed.

Electron contract: https://www.electronjs.org/docs/latest/api/app#apprequestsingleinstancelockadditionaldata

## Renderer opening route follow-up (2026-09-20)

The UI-tool absence above describes the earlier command work. Official Computer
Use subsequently read and operated the formal launcher; it is no longer a
current prerequisite blocker. See `native-launcher-open-20260920-r1`: the central
button sent `launcher:browser-focus-model` when stale state said visible, and the
separate toolbar open sent `launcher:browser-open-model`. Both formal calls
failed with the original refused old endpoint; neither is to be replayed.

Candidate `BrowserSurface` also routed the central system-Chrome open label via
the visibility toggle. It now calls the existing `openModelBrowser` callback
directly, exactly like toolbar open. Explicit focus and all embedded-browser
toggle behavior remain unchanged. This ensures central open reaches the existing
candidate ownership/recovery admission, not a new recovery algorithm or mode.

`browser-open-renderer-route-20260920-r1` preserves the failing-before regression
and passing-after result from the complete production component functions and
actual preload source. Hooks and IPC are stand-ins, not a mounted DOM or live
Electron/Chrome test. Error propagation, no fallback/retry, and embedded routes
are covered. Renderer typecheck/build are not a full runtime/NSIS package.

The change remains candidate-only. No formal hotpatch, installation, restart,
browser action, business input, permission change, or release-gate waiver is
authorized by these results. Dedicated browser readiness, safe installation and
real service recovery still require their existing separate gates. New command
switches must never be sent to the old formal executable.
