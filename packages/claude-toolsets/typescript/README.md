# @daytona/claude-toolsets

[Daytona](https://www.daytona.io) sandbox drivers for the Anthropic SDK's **computer** and **browser** toolsets (`computer_toolset_20260801`, `browser_toolset_20260801`), in TypeScript. Hand one to `client.beta.messages.toolRunner` and Claude drives a desktop or a Chromium that runs in an isolated Daytona sandbox, while your API keys, the model loop and the toolset stay in your process.

- **`DaytonaComputer`**: the sandbox desktop, through Daytona's [Computer Use API](https://www.daytona.io/docs/en/computer-use/).
- **`DaytonaBrowser`**: Chromium inside the sandbox, driven over the Chrome DevTools Protocol with Playwright through a signed Daytona [preview URL](https://www.daytona.io/docs/en/preview/).

Every member of both toolsets is implemented, including the browser members that are off by default (`read_console`, `read_network`, `javascript_exec`, `file_upload`).

## Installation

```bash
npm install @daytona/claude-toolsets @anthropic-ai/sdk
```

This release uses the Daytona v2 API through the Daytona SDK (`@daytona/sdk` `^2.20.0`, its `v2` namespace). Version 2.x of this package used the older v0 API; see [Migrating from 2.x](#migrating-from-2x). To stay on the v0 API, pin the previous major: `npm install @daytona/claude-toolsets@^2`.

`@anthropic-ai/sdk` is a peer dependency — install it yourself so the toolset base classes this package extends come from the exact SDK version your application runs. Version `0.132.0` or newer is required; that is the first release exporting the toolset helpers from `@anthropic-ai/sdk/helpers/beta/toolsets`. Chromium is driven with `playwright-core`, which is a direct dependency and downloads no browser: the one that matters already lives in the sandbox.

Set your keys in the environment:

```bash
export DAYTONA_API_KEY="..."    # https://app.daytona.io/dashboard/keys
export ANTHROPIC_API_KEY="..."
```

## Quickstart

Both drivers are built by an `async` factory, not `new`, because construction reaches the network: it leases a sandbox and starts the desktop or Chromium in it.

**Computer.** The SDK requires a `confirm` callback while `type`, `key` or `hold_key` is enabled. This one approves everything, which is only reasonable for a throwaway sandbox:

```ts
import Anthropic from "@anthropic-ai/sdk";
import { DaytonaComputer } from "@daytona/claude-toolsets";

const computer = await DaytonaComputer.create({ confirm: () => true });
try {
  for await (const message of new Anthropic().beta.messages.toolRunner({
    model: "claude-sonnet-5-5",
    max_tokens: 4096,
    tools: [computer],
    messages: [{ role: "user", content: "Open a terminal, run date, and tell me the output." }],
  })) {
    console.log(message);
  }
} finally {
  await computer.close();
}
```

**Browser.** Pass a `urlPolicy`; see [Safety](#safety):

```ts
import Anthropic from "@anthropic-ai/sdk";
import { DaytonaBrowser } from "@daytona/claude-toolsets";

const browser = await DaytonaBrowser.create({ urlPolicy: myPolicy });
try {
  for await (const message of new Anthropic().beta.messages.toolRunner({
    model: "claude-sonnet-5-5",
    max_tokens: 4096,
    tools: [browser],
    messages: [{ role: "user", content: "Open example.com and tell me the page heading." }],
  })) {
    console.log(message);
  }
} finally {
  await browser.close();
}
```

`try`/`finally` is the portable shape and the one these examples use. On a runtime and TypeScript target with [explicit resource management](https://github.com/tc39/proposal-explicit-resource-management), `await using computer = await DaytonaComputer.create(...)` works too — the SDK's toolset base class is async-disposable and disposal calls the same `close()`.

With no `sandbox` option, each driver creates a sandbox of its own and deletes it on `close()`. `DaytonaComputer` boots Daytona's default image and starts its desktop; `DaytonaBrowser` boots an image with Chromium (see [Images](#images)).

## Requirements

- **Node.js 22.15 or newer.**
- **ESM only.** The package ships ES modules with no CommonJS build, so import it from a package with `"type": "module"` (or from `.mts` files, or through a bundler). `require("@daytona/claude-toolsets")` will not work; from CommonJS use dynamic `await import(...)`.
- A **Daytona account and API key**, plus an Anthropic API key for the model loop.
- Self-hosted / custom API URL: the Daytona v2 API is Daytona Cloud only. If you need a custom API URL (self-hosted Daytona), stay on the last release built on Daytona SDK 0.x: `npm install @daytona/claude-toolsets@^1`.

## Sandbox lifecycle

| | How | On `close()` |
|---|---|---|
| **Owned** (default) | `DaytonaComputer.create({ createParams: { … } })`, or no options at all | deleted (`onClose: "stop"` stops it instead) |
| **Borrowed** | `DaytonaComputer.create({ sandbox })` with a v2 `Sandbox` | left running; `DaytonaBrowser` stops the Chromium it started |

`createParams` takes the options of `daytona.v2.create()` (`env`, `labels`, `resources`, `networkPolicy`, `lifecyclePolicy`, `region`, `persistent`, …) plus `image`, a v2 image name or `img_` id. `createTimeout` (default 120 seconds, a finite number greater than 0) is how long creation may take. If you pass your own `sandbox` or `daytona` client, create it with `@daytona/sdk` 2.20 or newer (`new Daytona()`, `await daytona.v2.create(...)`); a v0 sandbox (`daytona.v0`) does not work with this release.

A sandbox the driver creates always gets an explicit lifecycle, because v2 cannot turn a sandbox's lifetime off. Without one, v2 applies the project's default lifetime, or 300 seconds when the project has none, after which the sandbox is deleted, or paused if it is persistent:

| | `onClose: "delete"` (default) | `onClose: "stop"` |
|---|---|---|
| Lifetime | 1 day, then deleted | 1 day, then stopped |
| Idle timeout | 15 minutes, then deleted | 15 minutes, then stopped |
| Persistent | no | yes (v2 can stop only a persistent sandbox) |

If construction fails after the driver created its sandbox, the sandbox is deleted, also with `onClose: "stop"`. Creation is safe to retry on the network level: every create carries an idempotency key (the caller's `createParams.idempotencyKey`, or a fresh one), a create whose answer was lost is sent again with the same key, and a sandbox that `daytona.v2.create()` reports as failed is deleted and created once more (except after a `QueueTimeoutError`: pass `createParams.createTimeoutSeconds` to give up early when there is no capacity). Any other startup failure (the sandbox not reaching `started`, the desktop or Chromium not starting) is not retried: the sandbox is deleted and the error raised. `createTimeout` bounds the create and its retries strictly. A create still waiting for its answer at the deadline is given up: `create()` throws `SandboxCreateTimeoutError` at once, and if Daytona still makes the sandbox afterwards, the driver deletes it when the late answer arrives (Daytona goes on with an accepted create until the sandbox is deleted). A create whose answer was lost, with no time left to send it again, throws that lost-answer error (`SandboxCreateRequestTimeoutError` or `SandboxCreateConnectionError`), which carries the idempotency key a later create can reuse. The wait for `started` that follows gets what is left of `createTimeout`, but always at least 1 second, so construction can run up to a second past `createTimeout`. `createParams.lifecyclePolicy` is laid over these defaults key by key, so `{ idleExpirySeconds: 3600 }` changes the idle timeout and keeps the rest. `onClose: "stop"` together with `persistent: false` is refused. A borrowed sandbox keeps the lifecycle you gave it. A stopped borrowed sandbox is started, and a paused one resumed, before the driver uses it. If a start is already waiting for capacity, the driver waits for that one instead of requesting another; when Daytona finds no capacity in time, it throws the SDK's `QueueTimeoutError`.

`close()` is idempotent and safe after a failed construction: `create()` closes the half-built driver itself before rethrowing, so a sandbox created before the failure is still removed. Sandboxes the drivers create always carry the label `created-by=daytona-claude-toolsets`, so a leftover one can be found and removed by it; `createParams.labels` adds your own labels but cannot change that one. Options the drivers don't define (`confirm`, `configs`, `urlPolicy`, `filePolicy`, `toolConfigs`) go to the SDK unchanged.

Toolbox calls, which is how `DaytonaComputer` drives the desktop, count as activity for the idle timeout. `DaytonaBrowser` reaches Chromium through a preview URL instead, so it resets the sandbox's idle timer itself **around each browser member call**, counting the waiting that member is about to do rather than only the gap since the last one, so no single call leaves the sandbox unheard from for more than 45 seconds. That covers a busy tool-calling loop, not an idle one: neither driver does anything between calls, so a pause in the model loop (or in your own code) longer than the idle timeout can still delete or stop the sandbox underneath you, and so can a single navigation if you raise `navigationTimeout` past it. The drivers never change a sandbox's lifecycle policy after creating it.

### Images

- **`DaytonaComputer`** boots Daytona's default image (Debian, user `root`, home `/root`) and starts the sandbox's desktop with the Computer Use API: XFCE with a terminal and Firefox. Owned sandboxes run it at 1280×720; `resolution` picks 1024×768, 1280×720 or 1920×1080. A borrowed sandbox whose desktop is already running keeps its size.
- **`DaytonaBrowser`** needs Chromium in the sandbox, which the default image does not have. Unless `createParams.image` names one, the driver uses the package's Chromium image (below). Your own image needs `chromium` (or pass `chromium` with the binary's path), `python3` and `curl`.

### The Chromium image

`chromiumImage(daytona, { region })` returns the id of a ready image with Chromium in your project: Daytona's current default image plus Debian's `chromium`, fonts, `curl` and `procps`. `DaytonaBrowser` uses it by default, and you can boot a `DaytonaComputer` desktop from it when the model needs Chromium there too. On such a desktop Chromium is installed as `chromium`; start it with `--no-sandbox`: the image runs as root unless you pass `createParams.user`, and Chromium's own sandbox cannot start as root (as another user it needs user namespaces, which Daytona sandboxes don't allow):

```ts
import { Daytona } from "@daytona/sdk";
import { DaytonaComputer, chromiumImage } from "@daytona/claude-toolsets";

const daytona = new Daytona();
const image = await chromiumImage(daytona);
const computer = await DaytonaComputer.create({ daytona, createParams: { image }, confirm: myConfirm });
try {
  // ...
} finally {
  await computer.close();
}
```

- **Built once, then reused.** The first call in a project builds the image, which takes about half a minute; later calls, from either language, find it and return at once. Calls made together share one build. A build that fails is deleted and built once more; one that is not ready within 15 minutes throws `ChromiumImageError`. That wait comes before `createTimeout` starts for the sandbox: if the driver gave up sooner, the build would go on in Daytona all the same.
- **Follows Daytona's default image.** The recipe starts from whatever Daytona marks as its default Linux image when you call it (the platform image marked `default`, read with `images.iter({ platform: "true" })`; in `region`'s own default when you pass one). The image is named `daytona-claude-toolsets-chromium-<hash of the recipe>`, plus `-<region>` with a region, so a new Daytona default gets a new image on the next call and an unchanged one reuses the image you have. If no default can be found (none is marked, none comes from a registry, or the platform images cannot be read), the recipe starts from the default as of this release, `docker.io/daytonaio/sandbox@sha256:e468231b…` (Docker Hub tag 2.0.0).
- **Region.** Pass the same `region` you give the sandboxes in `createParams.region`; without one the image is built in the project's default region.
- **Permissions and network.** The API key must be allowed to read and create images in the project. The build installs Debian packages, so Debian's package mirrors must be reachable from Daytona's image build; a sandbox's `networkPolicy` applies to the sandbox, not to the build.
- The Python package (`daytona-claude-toolsets`, `chromium_image`) builds the same recipe under the same name, so the two share one image. Delete it in the [dashboard](https://app.daytona.io/dashboard) if you no longer want it; the next call builds it again.

## What's implemented

### `DaytonaComputer`

| Members | How |
|---|---|
| `screenshot`, `zoom` | Computer Use screenshots. `zoom` crops the real screen and scales the crop up to a screenshot's size. |
| `left_click`, `right_click`, `middle_click`, `double_click`, `triple_click`, `mouse_move`, `cursor_position`, `left_mouse_down`, `left_mouse_up`, `left_click_drag`, `scroll` (all four directions) | Native Computer Use mouse API. Modifiers in `text` go with the click, drag or scroll itself; a chord that ends in another key (`shift+a`, `space`) holds that key down through the API around the action. |
| `type` | One native Computer Use keyboard call, including tabs and newlines. |
| `key` | Takes xdotool-style names (`Return`, `Page_Up`, `ctrl+s`, `exclam`, single characters) and space-separated sequences. Keys the API names (Return, Tab, Escape, BackSpace, Delete, Insert, Home, End, Page_Up, Page_Down, the arrows, space, F1–F12 and characters) and modifier-only chords (`super`, `ctrl+alt`) go through the native keyboard. A single character the keyboard has no key for is typed. Keys the API has no name for (the numpad `KP_*`, F13–F24, Caps_Lock, Num_Lock, Menu, `XF86…` and other X keysym names) use XTest. |
| `hold_key` | Native keyboard down, an awaited sleep, and reverse-order up. A key the API has no name for uses XTest. |
| `wait` | sleeps in your process |

- **Coordinates** off the screen are refused with an error, never clamped.
- **Scaling**: owned sandboxes run at 1280×720 (`resolution`). A larger screen is scaled into `maxScreenshotSize` (default 1920×1200), and the model's coordinates are scaled back.
- **XTest** is a small Python script the driver uploads to `/tmp` in the sandbox and runs there with `python3`; it uses the X libraries of the image, or those of the desktop add-on when the image has none.
- **Freshness**: a screenshot waits `settleDelay` (0.3 s) after the last input.
- **Bounds**: `wait` and `hold_key` take 0–30 s, `key` repeats 1–100, `scroll` 1–50 notches.

### `DaytonaBrowser`

| Members | How |
|---|---|
| `navigate` | URL, `back`, `forward` or `reload`. A bare host gets `https://`. Every scheme other than http(s) and `about:blank` is refused, including `javascript:`, `view-source:`, `data:` and `file:`. |
| `read_page`, `find`, `get_page_text`, `scroll_to`, `form_input` | JavaScript in an isolated world, which shares the DOM but not the page's globals, so pages can neither read nor rewrite the `ref_N` element references. `find` is keyword matching over role, name and attributes, not a semantic search. |
| `screenshot`, `zoom` | CDP `Page.captureScreenshot`. `zoom` re-renders the region at a higher scale, so its detail is real. |
| `left_click`, `right_click`, `middle_click`, `double_click`, `triple_click`, `hover`, `mouse_move`, `left_click_drag`, `left_mouse_down`, `left_mouse_up`, `scroll`, `type`, `key`, `hold_key` | Playwright mouse and keyboard. Modifier chords are held during clicks, and ref targets are scrolled into view first. |
| `new_tab`, `list_tabs`, `switch_tab`, `close_tab` | Pages of one browser context. Popups become tabs, and every member honours `tab_id`. |
| `read_console`, `read_network` | Entries collected per tab since the last read (up to 1,000 each) |
| `javascript_exec` | CDP `Runtime.evaluate` in the page's own world, stopped after 10 s |
| `file_upload` | CDP `DOM.setFileInputFiles` with paths inside the sandbox; see [Files](#files) |
| `wait` | 0–30 s, pumping page events |

The browser-state report lists every tab (at most 100) with exactly one active. It carries `tab_opened` for new tabs and popups, download started/completed/failed with the source URL, refused page-started navigations, and dismissed dialogs, and it never throws. Native `alert`/`confirm`/`prompt` dialogs are dismissed and reported, so none can hang a tab. `beforeunload` is accepted, so the navigation the model asked for goes ahead.

## Safety

Before running either toolset, read **"Running a browser toolset safely"** / **"Running a computer toolset safely"** in the Anthropic SDK's toolset guides (`browser-toolset.md`, `computer-toolset.md`) and the [browser use tool docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/browser-use-tool). What the model sees on a page or screen steers what it does next. How this package covers the guide's checklist:

1. **URL policy.** Pass `urlPolicy`. Nothing is checked without one, and the SDK ships no policy: an unchecked run reaches whatever the sandbox's network reaches, services local to it included. The driver keeps that SDK behaviour rather than inventing a default, but `DaytonaBrowser.create()` logs one warning when it is given no policy, so an omission does not pass unnoticed. Passing `urlPolicy: null` installs a policy that refuses everything, which is the useful shape for a locked-down run, and warns about nothing.
2. **Request interception.** The driver applies the same `urlPolicy` to every request a page makes, with service workers blocked so they can't bypass it. A page-started navigation it refuses reaches the model as "A navigation was refused." WebSocket handshakes go through the same policy on their own hook, and a refused one is closed before it reaches the network. Playwright follows a redirect without routing it again, so interception sees first hops only; the driver therefore asks the policy once more about the address a page actually landed on. For `navigate` that refuses the call; for a navigation a click or a script started, the tab is taken back to a blank page before the next member runs and the model is told the navigation was refused. A sub-resource's redirect chain and the requests and sockets a shared worker makes are still outside it. Each intercepted request also makes a round trip to your process, which slows heavy pages. Allow the CDNs a site needs, or pages render without them.
3. **Egress.** The sandbox's network is the backstop. Set `createParams.networkPolicy` (for example `{ blockAll: true, allowDomains: ["example.com"] }`, or `{ blockAll: true, allowCidrs: ["203.0.113.0/24"] }`) to limit what the sandbox can reach. An `allowCidrs` list needs `blockAll: true` or `allowDomains` next to it, and an allow list (any `allowDomains`, even an empty one, or a non-empty `allowCidrs`) cannot go with an explicit `blockAll: false`; the drivers refuse both before building an image or creating anything. Chromium also runs with Local Network Access checks on.
4. **Files.** Uploads are refused unless you pass a `DaytonaFilePolicy`. The SDK's own `BetaNodeFilePolicy` is rejected at construction with a `ToolsetConfigError`, because it checks paths on the machine running your code, not in the sandbox. Downloads stay in the sandbox.
5. **Approval.** Gate consequential members with `confirm`. The SDK requires it for `javascript_exec` and `file_upload`, and for the computer's `type`, `key` and `hold_key`. `javascript_exec` runs in the page's own world, so an enabled one is the model acting as the page: it reads whatever the page can, and the URL policy does not contain it — that policy decides which addresses may be opened and requested, not what a script may touch in a page already open. It stays disabled unless you enable it in `configs`.
6. **Isolation.** Each driver gets its own sandbox by default. Chromium starts with a fresh profile and a scrubbed environment. Its own sandbox is off (`--no-sandbox`): it cannot start as root, and as a regular user it needs user namespaces that Daytona sandboxes don't let it create, so the Daytona sandbox is the isolation boundary. Its debugging port listens on loopback inside the sandbox, and is one the kernel chose: the driver reads it back from `DevToolsActivePort` in that fresh profile, so on a borrowed sandbox it can never attach to a browser someone else started. Daytona's preview proxy reaches a sandbox on its network address, not on loopback, so the driver starts a small relay next to Chromium (a Python script, on another port the kernel chose) that passes connections on to the debugging port and gives each request Chromium's own address as its `Host`.
   - **No public preview ports.** v2 ports are private unless exposed with `public: true`, and a public port needs no authentication at all: neither a Daytona sign-in nor a preview token. Anyone who has its URL reaches it, and the `token` a preview link returns for it is empty, which is not a credential to rely on. Do not make the relay's port or the desktop's VNC port public: one is unrestricted control of the browser, the other is the desktop. Both drivers warn at construction when the sandbox they leased has a public preview port, but neither refuses to run on one.

How the browser is reached: the driver connects through a **short-lived signed preview URL scoped to the relay's port**. That URL expires two minutes after it is issued — an established connection outlives that. On a sandbox the driver created, `close()` revokes it; v2 can only revoke every signed URL of a sandbox at once, so on a borrowed sandbox it is left to expire instead of taking your own signed URLs down with it. It never appears in logs or error text, and member errors are fixed phrases (`The navigation failed (net::ERR_NAME_NOT_RESOLVED).`) with no URLs, paths or exception text.

The CDP connection goes only to the scheme, host and port of that signed URL. Chromium's `/json/version` answer comes from inside the sandbox, so the driver takes nothing from it but the `/devtools/browser/<id>` path, and refuses an answer in any other shape before connecting. The version request follows no redirects. Playwright connects to a single-use relay on `127.0.0.1` in your process rather than to the sandbox. The relay opens the WebSocket to the signed URL itself, and fails the connection on any answer other than `101 Switching Protocols`, so a redirect on the upgrade cannot move it to another host.

That covers the driver's own credential, not yours. Your Daytona API key reaches the whole sandbox, the relay's port included, and so do preview tokens and signed URLs you create for that port yourself. Keep them out of logs, out of error text and out of anything a model can read.

### Files

```ts
import { DaytonaBrowser, DaytonaFilePolicy } from "@daytona/claude-toolsets";

const browser = await DaytonaBrowser.create({
  configs: { file_upload: { enabled: true } },
  confirm: myConfirm,
  filePolicy: new DaytonaFilePolicy({
    uploadRoots: ["/root/uploads"],
    exposeDownloadPaths: true,
  }),
});
```

Upload paths are sandbox paths. The policy admits absolute paths under a root, with `..` refused. The driver then resolves each one inside the sandbox, following symlinks, and checks the resolved path against the roots again. A file policy of your own declares no roots to re-check against, so there a path that resolves to somewhere else is refused outright — a link planted in an upload directory cannot carry the upload out of it. Resolving and uploading are two steps, not one, because the toolbox API hands back a path rather than a handle to hold; anything else running in the sandbox that can write to the upload directory could swap a checked file in between, so keep that directory writable only by you. Files API document ids are refused. Downloads are saved to `browser.downloadDir` in the sandbox (created `0700`, outside the upload roots). The model sees a download's path only with `exposeDownloadPaths: true`. Treat downloaded files as untrusted.

## Limitations

- **Computer:** the desktop is Linux only (XFCE). Keys the Computer Use API has no name for need `python3` in the image for XTest. A key held through the API around a click, drag or scroll takes a few round trips, so an application can see it held for a moment before the mouse action.
- **Browser:** frames are not traversed by `read_page`, `find` or `get_page_text`. `find` is keyword-based. A dropped CDP connection is not re-established, so build a new `DaytonaBrowser`. The relay needs `python3` in the image.

## Examples

| Script | What it does |
|---|---|
| [`examples/runComputer.ts`](examples/runComputer.ts) | Model-driven desktop task (default: open a terminal and run `date`) |
| [`examples/runBrowser.ts`](examples/runBrowser.ts) | Model-driven browser task with an example URL policy (`ALLOWED_DOMAINS`) |
| [`examples/exerciseComputer.ts`](examples/exerciseComputer.ts) | No model: every computer member against a real sandbox, results and refusals asserted |
| [`examples/exerciseBrowser.ts`](examples/exerciseBrowser.ts) | No model: every browser member against pages served inside a real sandbox |

The exercises borrow the sandbox named by `CTTS_SANDBOX_ID` when it is set. `CTTS_LABELS` (`key=value,key=value`) adds labels to every sandbox the examples create.

## Migrating from 2.x

Version 3 moves both drivers from the Daytona v0 API to the v2 API. The toolset members and what the model sees are unchanged. Sandboxes created with 2.x are v0 sandboxes and cannot be passed to version 3. To stay on the v0 API, pin the previous major: `npm install @daytona/claude-toolsets@^2`.

| 2.x (Daytona v0) | 3.x (Daytona v2) |
|---|---|
| `@daytona/sdk` `^2.0.0`, `daytona.v0` | `@daytona/sdk` `^2.20.0`, `daytona.v2` |
| `sandbox`: a v0 `Sandbox` (`@daytona/sdk/v0`) | `sandbox`: a v2 `Sandbox` (`@daytona/sdk/v2`, from `daytona.v2.create()` or `daytona.v2.get()`) |
| `createParams`: `CreateSandboxFromSnapshotParams` or `CreateSandboxFromImageParams` | `createParams`: `daytona.v2.create()` options plus `image` (a v2 image name or `img_` id) |
| `snapshot: "name"` | `image: "name"`: a v0 snapshot corresponds to a v2 image |
| `envVars`, `networkBlockAll`, `networkAllowList`, `domainAllowList` | `env`, `networkPolicy: { blockAll, allowCidrs, allowDomains }` |
| `autoStopInterval`, `autoArchiveInterval`, `autoDeleteInterval`, `ephemeral` | `lifecyclePolicy` (defaults above), `persistent` |
| Default snapshot with the desktop and Chromium, user `daytona`, home `/home/daytona` | Computer: default image (user `root`, home `/root`) with the desktop add-on. Browser: the package's Chromium image, built on first use |
| `resolution` default 1280×800, any size | default 1280×720; 1024×768, 1280×720 or 1920×1080 |
| Sandbox-wide `public: true` | Per-port public preview endpoints |

Breaking changes:

- **Lifecycle:** an owned sandbox is deleted after 15 idle minutes and after a day in any case (2.x left it to the v0 defaults: stop after 15 idle minutes, no lifetime). `onClose: "stop"` now creates a persistent sandbox, which an idle or lifetime timeout stops instead of deleting.
- **Images:** the browser's default image is built in your project on first use (about half a minute, once). A sandbox you pass to `DaytonaBrowser` must have Chromium, `python3` and `curl`.
- **Resolution:** only 1024×768, 1280×720 and 1920×1080; other sizes are refused before a sandbox is created. The default is 1280×720.
- **Paths:** the default user is `root` with home `/root`, so upload roots and other sandbox paths under `/home/daytona` move.
- **Signed preview URL:** the CDP connection goes through a relay on a second port, and `close()` revokes signed URLs only on a sandbox the driver created.
- **Public warning:** the drivers warn when the sandbox has any public preview port, since v2 has no sandbox-wide public flag.
- **Platform probe removed:** 2.x probed older daemons for the native hold endpoints and refused held input on them. Every v2 sandbox has them, so the probe and its `ToolError` are gone.
- **Custom API URLs** (self-hosted Daytona) are not supported by the v2 API; stay on `@daytona/claude-toolsets@^1`.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit over src, tests and examples
npm run build       # ESM + declarations into dist/
npm test            # unit tests (offline; Daytona and Playwright are stubbed)
npx tsx examples/exerciseComputer.ts  # live checks (need DAYTONA_API_KEY)
npx tsx examples/exerciseBrowser.ts
```

## License

[Apache-2.0](LICENSE)
