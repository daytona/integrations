# daytona-claude-toolsets

[Daytona](https://www.daytona.io) sandbox drivers for the Anthropic SDK's **computer** and **browser** toolsets (`computer_toolset_20260801`, `browser_toolset_20260801`). Hand one to `client.beta.messages.tool_runner` and Claude drives a desktop or a Chromium that runs in an isolated Daytona sandbox, while your API keys, the model loop and the toolset stay in your process.

- **`DaytonaComputer`** (and `AsyncDaytonaComputer`): the sandbox desktop, through Daytona's [Computer Use API](https://www.daytona.io/docs/en/computer-use/).
- **`DaytonaBrowser`**: Chromium inside the sandbox, driven over the Chrome DevTools Protocol with Playwright through a signed Daytona [preview URL](https://www.daytona.io/docs/en/preview/).

Every member of both toolsets is implemented, including the browser members that are off by default (`read_console`, `read_network`, `javascript_exec`, `file_upload`).

## Installation

```bash
pip install daytona-claude-toolsets             # DaytonaComputer
pip install 'daytona-claude-toolsets[browser]'  # + DaytonaBrowser (Playwright client only; no local browser)
```

Version 2 runs on the [Daytona v2 API](https://www.daytona.com/docs/migrate-from-v0.md) through the `daytona.v2` namespace of the Daytona SDK (`daytona>=2.20,<3`, no extras needed). Existing Daytona API keys work on v2.

Staying on Daytona v0: if you need the v0 API on Daytona Cloud, pin the previous major, which uses the SDK's `daytona.v0` namespace: `pip install "daytona-claude-toolsets<2"`. For a self-hosted Daytona, a custom API URL, or Daytona SDK 0.x, pin `"daytona-claude-toolsets<1"`. See [Migrating from 1.x](#migrating-from-1x) for what changed.

Set your keys in the environment:

```bash
export DAYTONA_API_KEY="..."    # https://app.daytona.io/dashboard/keys
export ANTHROPIC_API_KEY="..."
```

## Quickstart

**Computer.** The SDK requires a `confirm` callable while `type`, `key` or `hold_key` is enabled. This one approves everything, which is only reasonable for a throwaway sandbox:

```python
from anthropic import Anthropic
from daytona_claude_toolsets import DaytonaComputer

with DaytonaComputer(confirm=lambda context: True) as computer:
    for message in Anthropic().beta.messages.tool_runner(model="claude-sonnet-5-5", max_tokens=4096, tools=[computer], messages=[{"role": "user", "content": "Open a terminal, run date, and tell me the output."}]):
        print(message)
```

**Browser.** Pass a `url_policy`; see [Safety](#safety):

```python
from anthropic import Anthropic
from daytona_claude_toolsets import DaytonaBrowser

with DaytonaBrowser(url_policy=my_policy) as browser:
    for message in Anthropic().beta.messages.tool_runner(model="claude-sonnet-5-5", max_tokens=4096, tools=[browser], messages=[{"role": "user", "content": "Open example.com and tell me the page heading."}]):
        print(message)
```

With no `sandbox` argument, each driver creates a sandbox and deletes it when the `with` block exits. `DaytonaComputer` boots Daytona's default image and starts its desktop (XFCE, with a terminal and Firefox). Daytona's default image has no Chromium, so `DaytonaBrowser` boots an image with Chromium that it builds in your Daytona project the first time it needs one (`daytona-claude-toolsets-chromium-<hash>`: the default image plus Chromium and fonts; building it takes well under a minute) and reuses afterwards. Pass `create_params={"image": ...}` to use your own.

### A desktop with Chromium

The desktop of Daytona's default image has Firefox but no Chromium. `chromium_image()` returns the id of the browser's image, building it in your project the first time, so a `DaytonaComputer` can boot it too:

```python
from daytona import Daytona
from daytona_claude_toolsets import DaytonaComputer, chromium_image

daytona = Daytona()
image = chromium_image(daytona)  # with a region, pass the same one in create_params too

with DaytonaComputer(daytona=daytona, create_params={"image": image}, confirm=my_confirm) as computer:
    ...
```

On that desktop Chromium is installed as `chromium`; start it with `--no-sandbox`: the image runs as root unless you pass `create_params["user"]`, and Chromium's own sandbox cannot start as root (as another user it needs user namespaces, which Daytona sandboxes don't allow). The image follows Daytona's default image: it is built on the default the platform reports at run time (`daytona.v2.images.list(platform="true")`, the entry marked `default`, in the requested region when you pass one) plus Chromium and fonts. Its name is a hash of that recipe, so a new Daytona default gets a new image on its next use, and an unchanged one reuses the image already built. If the platform reports no default image with a registry source, or cannot be asked, the recipe starts from Daytona's default image as pinned in this release (`docker.io/daytonaio/sandbox@sha256:e468231b…`). Building needs an API key that may create images, and the build fetches Chromium from Debian's package mirrors; a build that is not ready within 15 minutes raises `TimeoutError`, and a failed one is deleted and built once more.

## Sandbox lifecycle

| | How | On `close()` |
|---|---|---|
| **Owned** (default) | no arguments, or `create_params={...}`: keyword arguments for `Daytona().v2.create()` plus `image` | deleted (`on_close="stop"` stops it instead) |
| **Borrowed** | `DaytonaComputer(sandbox)` with a `Sandbox` from `Daytona().v2.create()` or `.get()` | left running; `DaytonaBrowser` stops the Chromium it started |

```python
from daytona_claude_toolsets import DaytonaComputer

computer = DaytonaComputer(
    confirm=my_confirm,
    resolution=(1920, 1080),
    create_params={
        "region": "us-east-iad-2",
        "labels": {"team": "qa"},
        "env": {"TZ": "UTC"},
        "lifecycle_policy": {"timeout_seconds": 3600},  # merged over the defaults below
    },
)
```

`create_params` takes the options of [`Daytona().v2.create()`](https://www.daytona.com/docs/sandboxes.md) (`env`, `labels`, `resources`, `network_policy`, `lifecycle_policy`, `region`, `user`, ...) and `image`, an image name or `img_` id. `wait_seconds` is set from `create_timeout`. The caller's dict is not changed.

Daytona v2 always ends a sandbox after its lifetime, and without a lifecycle policy that lifetime is your project's default or 300 seconds. So every sandbox a driver creates gets one: a lifetime of **one day** and an idle timeout of **15 minutes**, each **deleting** the sandbox. A `lifecycle_policy` in `create_params` is laid over those defaults key by key. `on_close="stop"` creates the sandbox **persistent** (v2 can only stop a persistent sandbox) and makes both timeouts stop it instead; it is refused together with `persistent=False`. Daytona v2 never deletes a stopped sandbox by itself, so delete it when you are done.

A borrowed sandbox that is stopped is started, and a paused one is resumed with its memory (a start already waiting for capacity is waited for, not requested again; when Daytona finds no capacity in time, the driver raises the SDK's `QueueTimeoutError`); its desktop is started if it is not running, at `resolution` when you pass one, else at the size its owner last chose. A running desktop is left at its size.

`close()` is idempotent and safe after a failed construction: a sandbox created before the failure is still deleted, even with `on_close="stop"`. Creates carry an idempotency key (`create_params["idempotency_key"]`, else a fresh one): a create whose answer was lost to a timeout or a dropped connection is sent again with the same key, so it neither leaks nor duplicates a sandbox, and a sandbox the create itself reports as failed is deleted and replaced once. One that fails while the driver waits for it to start is deleted and the error raised. `create_timeout` (seconds, default 120, a finite number above 0) bounds the create: every request and the pauses between them. When it runs out first the driver raises `TimeoutError` at once; Daytona does not stop a create it has admitted, so if that create later returns a sandbox, the driver deletes it. When a create's answer was lost and no time is left to send it again (or three requests all lost theirs), that error is raised instead (`SandboxCreateRequestTimeoutError` or `SandboxCreateConnectionError`, from `daytona.v2`), not `TimeoutError`; it carries the create's `idempotency_key`, and creating again with that key returns the sandbox, if one was made. The wait for the sandbox to start then gets what is left of `create_timeout`, but always at least one second, so the whole can take up to a second longer. Sandboxes the drivers create always carry the label `created-by=daytona-claude-toolsets`, so a leftover one can be found and removed by it (`Daytona().v2.search_iter(labels={"created-by": "daytona-claude-toolsets"})`); `create_params["labels"]` adds your own labels but cannot change that one. Keyword arguments the drivers don't define (`confirm`, `configs`, `url_policy`, `file_policy`, `tool_configs`) go to the SDK unchanged.

Daytona's idle timeout counts requests through the SDK, and traffic through a preview URL only while data flows. `DaytonaBrowser` reaches Chromium through a preview URL, so a long model turn, or a member that waits on a page, sends nothing. It therefore resets the sandbox's idle timer (`reset_idle_timer()`) as a best effort **around each browser member call**, counting the waiting that member is about to do rather than only the gap since the last one, so a successful reset keeps any single call's quiet window within 45 seconds. A reset failure is logged at debug level and does not fail the browser call. The reset covers a busy tool-calling loop, not an idle one: the driver resets nothing between calls, so a pause in the model loop (or in your own code) longer than the idle timeout can still end the sandbox underneath you, and so can a single navigation if you raise `navigation_timeout` past it. It never changes the sandbox's lifecycle policy, so a borrowed sandbox keeps the one you configured. Neither the idle reset nor activity extends the one-day lifetime.

`AsyncDaytonaComputer` takes the same arguments through `await AsyncDaytonaComputer.create(...)`, for `AsyncAnthropic`. Its `sandbox` is the Daytona SDK's synchronous handle, and the synchronous client refuses to run inside an event loop, so call it in a worker thread from async code (`await asyncio.to_thread(computer.sandbox.exec, "ls")`). There is no async browser driver yet, but `DaytonaBrowser` runs Playwright and its own Daytona calls on threads of its own, so it can be built and called from inside an event loop (each call blocks it). `browser.sandbox` is the same synchronous handle as above: call it through `asyncio.to_thread` from async code.

## What's implemented

### `DaytonaComputer`

| Members | How |
|---|---|
| `screenshot`, `zoom` | Computer Use screenshots. `zoom` crops the real screen and scales the crop up to a screenshot's size. |
| `left_click`, `right_click`, `middle_click`, `double_click`, `triple_click`, `mouse_move`, `cursor_position`, `left_mouse_down`, `left_mouse_up`, `left_click_drag`, `scroll` (all four directions) | Computer Use mouse API: click counts, held buttons, and modifier chords held during clicks, drags and scrolls. A plain key in the chord (`shift+a` + click) is held with the keyboard's own down and up around the mouse call. |
| `type` | Computer Use keyboard, in calls of up to 4,000 characters, tabs and newlines included. |
| `key` | xdotool-style names (`Return`, `Page_Up`, `ctrl+s`, `exclam`, single characters) and space-separated sequences. Keys the Computer Use keyboard names (Enter, Tab, Escape, arrows, Home/End, Page Up/Down, Insert, Delete, F1–F12, characters on the keymap) go through it; a modifier on its own (`super`, `ctrl+alt`) is pressed and released with its down and up. A single character off the keymap is typed. The keys it has no name for — every numpad key (`KP_Enter`, `KP_Add`, `KP_5` ...), F13–F24, Caps Lock, Num Lock, Menu, `XF86…` media keys and other X keysym names — are sent as X keysyms with XTest. |
| `hold_key` | Keyboard down, a sleep in your process, and up in reverse order (released even when the hold fails). A key with no Computer Use name is held with XTest. |
| `wait` | sleeps in your process |

- **Coordinates** off the screen are refused with an error, never clamped.
- **Scaling**: owned sandboxes run at 1280×720 (`resolution=`: 1024×768, 1280×720 or 1920×1080, the sizes the Computer Use API starts). A larger screen is scaled into `max_screenshot_size` (default 1920×1200), and the model's coordinates are scaled back.
- **Freshness**: a screenshot waits `settle_delay` (0.3 s) after the last input.
- **Bounds**: `wait` and `hold_key` take 0–30 s, `key` repeats 1–100, `scroll` 1–50 notches.

### `DaytonaBrowser`

| Members | How |
|---|---|
| `navigate` | URL, `back`, `forward` or `reload`. A bare host gets `https://`. Every scheme other than http(s) and `about:blank` is refused, including `javascript:`, `view-source:`, `data:` and `file:`. |
| `read_page`, `find`, `get_page_text`, `scroll_to`, `form_input` | JavaScript in an isolated world, which shares the DOM but not the page's globals, so pages can neither read nor rewrite the `ref_N` element references. `find` is keyword matching over role, name and attributes, not a semantic search. |
| `screenshot`, `zoom` | CDP `Page.captureScreenshot`. `zoom` re-renders the region at a higher scale, so its detail is real. |
| clicks, `hover`, `mouse_move`, `left_click_drag`, `left_mouse_down`/`up`, `scroll`, `type`, `key`, `hold_key` | Playwright mouse and keyboard. Modifier chords are held during clicks, and ref targets are scrolled into view first. |
| `new_tab`, `list_tabs`, `switch_tab`, `close_tab` | Pages of one browser context. Popups become tabs, and every member honours `tab_id`. |
| `read_console`, `read_network` | Entries collected per tab since the last read (up to 1,000 each) |
| `javascript_exec` | CDP `Runtime.evaluate` in the page's own world, stopped after 10 s |
| `file_upload` | CDP `DOM.setFileInputFiles` with paths inside the sandbox; see [Files](#files) |
| `wait` | 0–30 s, pumping page events |

The `browser_state` report lists every tab (at most 100) with exactly one active. It carries `tab_opened` for new tabs and popups, download started/completed/failed with the source URL, refused page-started navigations, and dismissed dialogs, and it never raises. Native `alert`/`confirm`/`prompt` dialogs are dismissed and reported, so none can hang a tab. `beforeunload` is accepted, so the navigation the model asked for goes ahead.

## Safety

Before running either toolset, read **"Running a browser toolset safely"** / **"Running a computer toolset safely"** in the Anthropic SDK's toolset guides (`browser-toolset.md`, `computer-toolset.md`) and the [browser use tool docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/browser-use-tool). What the model sees on a page or screen steers what it does next. How this package covers the guide's checklist:

1. **URL policy.** Pass `url_policy`. Nothing is checked without one, and the SDK ships no policy: an unchecked run reaches whatever the sandbox's network reaches, services local to it included. The driver keeps that SDK behaviour rather than inventing a default, but `DaytonaBrowser()` logs one warning when it is given no policy, so an omission does not pass unnoticed. Passing `url_policy=None` installs a policy that refuses everything, which is the useful shape for a locked-down run, and warns about nothing.
2. **Request interception.** The driver applies the same `url_policy` to every request a page makes (with `member=None`), with service workers blocked so they can't bypass it. A page-started navigation it refuses reaches the model as "A navigation was refused." WebSocket handshakes go through the same policy on their own hook (a refused one is closed before it reaches the network). Playwright follows a redirect without routing it again, so interception sees first hops only; the driver therefore asks the policy once more about the address a page actually landed on. For `navigate` that refuses the call; for a navigation a click or a script started, the tab is taken back to a blank page before the next member runs and the model is told the navigation was refused. A sub-resource's redirect chain and the requests and sockets a shared worker makes are still outside it. Each intercepted request also makes a round trip to your process, which slows heavy pages. Allow the CDNs a site needs, or pages render without them.
3. **Egress.** The sandbox's network is the backstop. Daytona applies your organization's network tier. On tiers that allow it, set `network_policy` in `create_params`: `{"allow_domains": [...]}`, `{"block_all": True, "allow_cidrs": [...]}` or `{"block_all": True}`. An `allow_cidrs` list restricts egress only together with `block_all: True` (or `allow_domains`), and no allow list goes with `block_all: False`; the driver refuses either mistake before creating anything. Chromium also runs with Local Network Access checks on. The first browser in a project needs Debian's package mirrors to build its image.
4. **Files.** Uploads are refused unless you pass a `DaytonaFilePolicy`, and `BetaLocalFilePolicy` is refused because it checks paths on your machine, not in the sandbox. Downloads stay in the sandbox.
5. **Approval.** Gate consequential members with `confirm`. The SDK requires it for `javascript_exec` and `file_upload`, and for the computer's `type`, `key` and `hold_key`. `javascript_exec` runs in the page's own world, so an enabled one is the model acting as the page: it reads whatever the page can, and the URL policy does not contain it — that policy decides which addresses may be opened and requested, not what a script may touch in a page already open. It stays disabled unless you enable it in `configs`.
6. **Isolation.** Each driver gets its own sandbox by default. Chromium starts with a fresh profile and a scrubbed environment (`env -i`). Its own sandbox is off (`--no-sandbox`): it cannot start as root, and as a regular user it needs user namespaces that Daytona sandboxes don't let it create, so the Daytona sandbox is the isolation boundary. Its debugging port listens on loopback inside the sandbox, and is one the kernel chose: the driver reads it back from `DevToolsActivePort` in that fresh profile, so on a borrowed sandbox it can never attach to a browser someone else started.
   - **No public ports.** Daytona v2 makes ports public one by one (`sandbox.ports.expose(port, public=True)`), and a public port needs no authentication at all. Do not make the desktop's ports public (its VNC server on 5900 has no password) or any port of a browser sandbox (the relay in front of Chromium's debugging port listens on a free port, and reaching it is unrestricted control of the browser). Ports are private by default; leave them that way. Both drivers warn at construction when the sandbox they borrow has a public port, but neither refuses to run on one.

How the browser is reached: Chromium's debugging port listens on loopback only, which Daytona's preview proxy cannot reach, so the driver starts a small relay next to it in the sandbox (Python, from the sandbox's `python3`, under the same process tag as Chromium). The relay listens on a free port and forwards to Chromium, giving each request Chromium's own address as its `Host`. The driver connects to the relay through a **short-lived signed preview URL scoped to the relay's port**, and never sends a sandbox-wide preview token. That URL expires two minutes after it is issued — an established connection outlives that. On a sandbox the driver created, `close()` also revokes it; Daytona v2 revokes every signed preview URL of a sandbox at once, so on a borrowed sandbox the driver leaves its owner's URLs alone and lets its own expire. It never appears in logs or error text, and member errors are fixed phrases (`The navigation failed (net::ERR_NAME_NOT_RESOLVED).`) with no URLs, paths or exception text.

The CDP connection goes only to the scheme, host and port of that signed URL. Chromium's `/json/version` answer comes from inside the sandbox, so the driver takes nothing from it but the `/devtools/browser/<id>` path, and refuses an answer in any other shape before connecting. The version request follows no redirects. Playwright connects to a single-use relay on `127.0.0.1` in your process rather than to the sandbox. That relay opens the WebSocket to the signed URL itself, and fails the connection on any answer other than `101 Switching Protocols`, so a redirect on the upgrade cannot move it to another host.

That covers the driver's own credential, not the sandbox's. Any other preview link to the sandbox (`sandbox.ports.preview_link(port)`) is a credential for that port, and the sandbox's access tokens reach more. Keep them out of logs, out of error text and out of anything a model can read.

### Files

```python
from daytona_claude_toolsets import DaytonaBrowser, DaytonaFilePolicy

browser = DaytonaBrowser(
    configs={"file_upload": {"enabled": True}},
    confirm=my_confirm,
    file_policy=DaytonaFilePolicy(upload_roots=["/root/uploads"], expose_download_paths=True),
)
```

Upload paths are sandbox paths. The policy admits absolute paths under a root, with `..` refused. The driver then resolves each one inside the sandbox, following symlinks, and checks the resolved path against the roots again. A file policy of your own declares no roots to re-check against, so there a path that resolves to somewhere else is refused outright — a link planted in an upload directory cannot carry the upload out of it. Resolving and uploading are two steps, not one — the toolbox API hands back a path, not a handle to hold — so anything else running in the sandbox that can write to the upload directory could swap a checked file in between; keep that directory writable only by you. Files API `document_ids` are refused. Downloads are saved to `browser.download_dir` in the sandbox (created `0700`, outside the upload roots). The model sees a download's path only with `expose_download_paths=True`. Treat downloaded files as untrusted.

## Limitations

- **Computer:** the XTest fallback needs `python3` in the sandbox (Daytona's default image has it) and uses the desktop's own X libraries. A keysym XTest sends that is not on the desktop's keymap is mapped onto a spare key for that one call.
- **Browser:** frames are not traversed by `read_page`/`find`/`get_page_text`. `find` is keyword-based. A dropped CDP connection is not re-established, so build a new `DaytonaBrowser`. Use it from one thread at a time. A borrowed sandbox needs Chromium and `python3` on `PATH`. Building the browser image (or `chromium_image()`) needs an API key that may create images.

## Examples

| Script | What it does |
|---|---|
| [`examples/run_computer.py`](examples/run_computer.py) | Model-driven desktop task (default: open a terminal and run `date`) |
| [`examples/run_browser.py`](examples/run_browser.py) | Model-driven browser task with an example URL policy (`ALLOWED_DOMAINS`) |
| [`examples/exercise_computer.py`](examples/exercise_computer.py) | No model: every computer member against a real sandbox, results and refusals asserted |
| [`examples/exercise_browser.py`](examples/exercise_browser.py) | No model: every browser member against pages served inside a real sandbox |

The `exercise_*` scripts add the labels in `EXERCISE_LABELS` (`key=value,key=value`) to every sandbox they create.

## Migrating from 1.x

Version 2 moves from the Daytona v0 API to v2. The toolsets, their members and what the model sees are unchanged; these settings changed:

| 1.x (Daytona v0) | 2.x (Daytona v2) |
|---|---|
| `daytona[v0-sdk]>=2,<3` | `daytona>=2.20,<3` (v2 namespace, no extras) |
| `sandbox=` a `daytona.v0.Sandbox` | `sandbox=` a `daytona.v2.Sandbox` (`Daytona().v2.create()` / `.get()`) |
| `create_params=CreateSandboxFromSnapshotParams(...)` / `CreateSandboxFromImageParams(...)` | `create_params={...}`: `Daytona().v2.create()` options plus `image` (v0 snapshots are v2 images: pass an image name or `img_` id) |
| `env_vars`, `labels`, `os_user`, `domain_allow_list` / `network_allow_list` / `network_block_all` | `env`, `labels`, `user`, `network_policy` |
| `auto_stop_interval` and Daytona's defaults (stop after 15 idle minutes) | Explicit lifecycle: one-day lifetime and 15-minute idle timeout, both **deleting** the sandbox; override with `create_params["lifecycle_policy"]` |
| `on_close="stop"` | Creates the sandbox persistent, and the timeouts stop it instead of deleting it |
| `resolution=(1280, 800)` (default; owned sandboxes only, set with `VNC_RESOLUTION`) | 1280×720 by default; `resolution` is one of 1024×768, 1280×720, 1920×1080, and also sizes a borrowed sandbox's desktop that the driver starts |
| Default snapshot: user `daytona`, home `/home/daytona`, desktop and Chromium in the image | Default image `daytona-base`: user `root`, home `/root`, desktop as a platform add-on (XFCE, terminal, Firefox), no Chromium: the browser builds its own image once per project |
| Sandbox-wide `public=True` warning | Warning when the borrowed sandbox has a public port |
| Capability probe and "recreate the sandbox" error for older daemons | Removed: every member uses the v2 Computer Use API |
| XTest for modifier-only chords and for plain keys held during clicks | The Computer Use keyboard's down and up; XTest only for keys it has no name for (all numpad keys now) |
| `close()` revoked the browser's signed preview URL | Only on a sandbox the driver created (v2 revokes every signed URL of a sandbox at once) |
| `DaytonaBrowser` used from one thread, outside an event loop | Playwright and the driver's Daytona calls run on its own threads; it works inside an event loop too (`browser.sandbox` then through `asyncio.to_thread`) |

## Development

```bash
python -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"
pytest                               # unit tests (offline, Daytona and Playwright mocked)
python examples/exercise_computer.py # live checks (need DAYTONA_API_KEY)
python examples/exercise_browser.py
ruff check . && black --check . && mypy daytona_claude_toolsets
```

## License

[Apache-2.0](LICENSE)
