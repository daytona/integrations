# agentenv-daytona

Runs [AgentEnv Framework](https://github.com/scaleapi/agentenv-framework) sandboxes on [Daytona](https://www.daytona.io),
through Daytona's v2 API. Each sandbox is a Daytona sandbox running its own Docker daemon, presented to AgentEnv as a
VM. AgentEnv's docker-in-VM flows run on it unchanged: the gateway's docker-compose, an agent's `docker run`, image
loading and building, and artifact collection.

The package is an AgentEnv plugin. Installing it registers the **`daytona-v2`** sandbox provider through the
`agent_env.sandbox_providers` entry point, so nothing in AgentEnv itself changes.

> **Why `daytona-v2`?** agentenv-framework 0.9.1353 and later ship a built-in provider called `daytona`, built on
> Daytona's v0 API and SDK 0.x. A plugin can't replace a built-in, so this package registers under its own name and
> works next to it, on old and new agentenv-framework releases alike. Coming from 1.x? See
> [Migrating from 1.x](#migrating-from-1x).

## Set up

### 1. Install

```bash
pip install agentenv-daytona      # or: uv add agentenv-daytona
```

It installs `agentenv-framework` and the Daytona Python SDK (`daytona>=2.15,<3`). `agent-env plugin list` then
shows `sandbox provider daytona-v2`. Don't install agentenv-framework's own `daytona` extra next to it: that extra
pins the Daytona SDK 0.x.

### 2. Get a Daytona API key

Create a key in the [Daytona dashboard](https://app.daytona.com/dashboard/keys). For local work, export it:

```bash
export DAYTONA_API_KEY=dtn_...
```

For a shared deployment, put it in your secret store instead, for example as `daytona_api_key`, and reference
it with `secret:daytona_api_key`. Never put the key itself in `config.toml`. The provider reads the key only
from its config, never from the process environment.

### 3. Configure

A complete `.agentenv/config.toml` that runs every environment and agent on Daytona, with the local stores:

```toml
[sandbox]
default       = "daytona-v2"   # environments and sandboxes
agent_default = "daytona-v2"   # agents

[sandbox.providers.daytona-v2.config]
api_key = "env:DAYTONA_API_KEY"   # or "secret:daytona_api_key"
```

To keep the local default and use Daytona per run instead, add only the `[sandbox.providers.daytona-v2.config]`
table and pass `--sandbox daytona-v2`. `agent-env config show` prints the file in effect and masks the key.

### 4. Run something

The bundled `hello` task deploys a sandbox, loads a file into it and checks it, with no model needed:

```console
$ agent-env run hello --sandbox daytona-v2
[tasks/hello.json] step 1/3 box (deploy_sandbox)
[tasks/hello.json] step 1/3 box done in 1.1s
[tasks/hello.json] step 2/3 load (load_artifact)
[tasks/hello.json] step 2/3 load done in 0.1s
[tasks/hello.json] step 3/3 hello (verify_sandbox)
[tasks/hello.json] step 3/3 hello done in 0.0s
[tasks/hello.json] passed in 1.4s

Tasks:
  tasks/hello.json v3: passed (hello: 1), 1.4s, instance @local/agentenv-framework/hello/hello-5yfg6ym3

Tore down 1 sandbox.
```

The first sandbox a project creates in a region also builds the host image there (see below), which takes about
a minute, once.

## Configuration reference

All keys go under `[sandbox.providers.daytona-v2.config]`. Unknown keys are refused.

| Key | Default | Meaning |
|---|---|---|
| `api_key` | required | The Daytona API key, as an `env:` or `secret:` reference. |
| `region` | the project's default region | The Daytona region sandboxes are created (and the host image is built) in. |
| `image` | unset | A Docker-capable Daytona image (name or `img_…` id) in your project to boot instead of the host image. Not with `base_image`. |
| `base_image` | Daytona's default Linux image (Debian 13), pinned by digest | The Debian or Ubuntu image the host image is built on. |
| `egress_hosts` | `[]` | Extra hostnames every restricted sandbox may reach, e.g. `["*.internal.example"]`. |

## Examples

**A shared deployment.** The key comes from the secret store, sandboxes go to one region, and cost is grouped
by attribution:

```toml
[sandbox]
default       = "daytona-v2"
agent_default = "daytona-v2"
attribution   = { team = "env-pod", project_id = "env:PROJECT_ID?unassigned" }

[sandbox.providers.daytona-v2.config]
api_key = "secret:daytona_api_key"
region  = "us"
```

**Your own image.** Boot a Docker-capable image you maintain instead of the built-in host image:

```toml
[sandbox.providers.daytona-v2.config]
api_key = "env:DAYTONA_API_KEY"
image   = "my-agentenv-docker"
```

**A sandbox with restricted egress.** In a task, `deploy_sandbox` and `deploy_agent` take a `network_policy`;
Daytona enforces it for the sandbox and every container in it:

```json
{"id": "box", "type": "deploy_sandbox", "sandbox_name": "box", "sandbox_mode": "vm", "sandbox_type": "daytona-v2",
 "network_policy": {"mode": "allowlist", "allow_hosts": ["pypi.org", "files.pythonhosted.org"]}}
```

**A fallback chain.** Try Daytona first and fall back to another provider when a sandbox can't be created:

```toml
[sandbox]
default = "daytona-v2,e2b"
```

**From Python.** Build the configured provider and create a VM directly:

```python
import asyncio

from agent_env.providers.sandbox_providers.sandbox_provider import build_sandbox_provider


async def main() -> None:
    provider = build_sandbox_provider("daytona-v2")
    sandbox = await provider.create_vm(cpu=2, memory=4096, exposed_ports=[8080], timeout=900)
    try:
        print(await sandbox.exec_with_output("sudo", "docker", "info", "--format", "{{.ServerVersion}}"))
        print(sandbox.tunnel_urls[8080])   # https://8080-<id>.<preview domain>
    finally:
        await sandbox.terminate()


asyncio.run(main())
```

## The host image

Sandboxes boot from a Docker host image the provider defines in code: `base_image` with Docker Engine, the Compose
v2 plugin, `sudo`, `curl`, `jq` and a small `runc` shim added (see [HTTPS under an allowlist](#https-under-an-allowlist)).
The first sandbox a project creates in a region builds it as a named image, `agentenv-host-<recipe hash>[-<region>]`,
which every later sandbox boots from in about a second. Daytona starts the image's Docker daemon at boot, and the
provider waits until Docker answers (up to 180 seconds) before handing the sandbox over. Commands run as `root`.

A new release that changes the recipe, or a different `base_image`, gets a new name and a new build; older host
images stay in the project until you delete them. To see the current name and clean up the rest:

```bash
python -c "from agentenv_daytona.image import host_image_name; print(host_image_name())"   # add region="..." if set
daytona image list
daytona image delete agentenv-host-<old hash> --yes
```

With `image`, the provider boots that image instead. It must ship Docker Engine (`dockerd` on the standard path, or a
Docker entrypoint, which Daytona starts at boot; see [Docker](https://www.daytona.com/docs/docker.md)) and the Compose
v2 plugin, leave `/var/lib/docker` and
`/var/lib/containerd` empty, and have `bash`, `sudo` and `curl`. Images that predate Daytona's v2 API (v0 snapshots)
convert on first use. To have containers trust Daytona's egress proxy under an allowlist, build your image on top
of `agentenv_daytona.image.host_image(...)`, which installs the shim.

## Resources and lifetime

- **Size:** a fixed shape. AgentEnv's CPU request counts vCPUs and Daytona's cores (2 vCPUs each), so `cpu=4`
  becomes 2 cores, in steps of half a core. Memory and disk follow the request in MiB. All three are raised to the
  Docker-in-Docker floor of 1 core, 4 GiB memory and 10 GiB disk. With `image`, the same sizes apply.
- **Lifetime:** the sandbox's `timeout` is its hard lifetime: Daytona deletes it when the time runs out. It never
  stops early for being idle, even when the project sets an idle timeout by default. A `timeout` above your
  organization's plan maximum (24 hours on Starter, 48 hours on Team) fails at once with a `ValueError` naming the
  maximum; nothing is created, and the value is never shortened silently.
- **Cleanup:** a create is idempotent per sandbox name, so a create whose answer got lost is sent again and returns
  the same sandbox. When a create fails or its caller is cancelled, the provider sends it once more without waiting
  and deletes what comes back, retrying through brief Daytona API errors; if Daytona stays unreachable, the sandbox
  runs until its lifetime ends. A create Daytona answers with "busy" is tried again up to 5 times; one refused
  because the organization is at a limit (e.g. concurrent sandboxes) fails at once, so a fallback chain moves on.

## Networking

- **Ports:** each exposed port is made a public preview endpoint, `https://<port>-<id>.<preview domain>`, which fills
  `tunnel_urls`. The URLs need no token, like the other providers' tunnels: anyone with the URL can open the port
  while the sandbox lives. Ports that are not exposed stay private.
- **Preview domain:** it is read from Daytona, never written down: from every sandbox's own preview URLs (a restricted
  sandbox with no exposed ports asks Daytona for one privately and removes it again). It differs between regions
  (e.g. `ash-1.daytonaproxy03.net`). Each domain seen is added to every restricted sandbox's allowlist and published
  in the provider's `EGRESS_HOSTS`, so restricted workloads reach each other's ports. As with every AgentEnv platform's
  domain (`*.e2b.app`, `*.modal.host`, …), the wildcard admits any public Daytona sandbox on that domain, not only the
  run's own.
- **Egress:** allow-all, or an allowlist of hostnames (`*.` wildcards) and IPv4 CIDRs, up to 128 entries together,
  enforced by a [Daytona network policy](https://www.daytona.com/docs/network-limits.md). IP addresses go in as
  CIDRs (`1.2.3.4/32`), not hosts; IPv6 is refused. An empty allowlist blocks everything. Daytona applies a policy
  in about a second; the provider waits for it before handing a sandbox over or going on after an update, and fails
  if Daytona reports it failed or hasn't applied it within 60 seconds.
- **Downloads:** before a restricted sandbox downloads an image tarball or object from a signed URL, that URL's host
  is added to its allowlist, and the download waits (up to 60 seconds) until the host answers. A policy update that
  raced another one is read again and retried.
- **Reconnect:** `get_sandbox` restores the ports, their URLs and the egress policy Daytona enforces. A policy it
  can't express, or one Daytona failed (or is still trying) to apply, leaves `network_policy` unknown, and image
  loading then fails closed.

### HTTPS under an allowlist

Under a hostname allowlist, Daytona sends the sandbox's web traffic (ports 80 and 443, HTTP/1.1) through a proxy that
re-signs HTTPS with a CA it installs in the sandbox at `/etc/rlp/ca-bundle.pem`. The sandbox's own tools and the Docker
daemon (`docker pull`) trust it already. Containers would not, so the host image's `runc` shim gives every container,
`docker exec` and `docker build` step started while that CA exists:

- `/etc/rlp/ca-bundle.pem` (the public roots plus the proxy's CA) and `/etc/rlp/ca.pem`, mounted read-only;
- `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO` and `DENO_CERT` pointing at the bundle,
  and `NODE_EXTRA_CA_CERTS` at the CA. These replace any value the image or the command sets, since only the proxy's
  CA verifies what comes back through it.

Python, curl and BusyBox `wget` (tested), and other clients that read these variables (Node, Go, git), then reach
allowlisted HTTPS hosts unchanged. Clients that keep their own trust store (a Java keystore), pin certificates or
require HTTP/2 still fail; CIDR-only allowlists don't go through the proxy. A container started before its sandbox's
first hostname allowlist doesn't get the CA.

## Usage and cost

Each sandbox carries labels: `agentenv.managed=true`, `agentenv.ports`, one `agentenv.attr.<key>` per attribution value
(values slugged, at most 255 characters) and, when it boots from the host image, `agentenv.host-image` with the recipe
version. Its name is `ae-<random>-<attribution values>`. Running sandboxes can be filtered by these labels in the
[Daytona dashboard](https://app.daytona.com/dashboard/sandboxes) or with the SDK's
`AsyncDaytona().v2.search(labels=...)`.

The provider logs one `agent_env.daytona_sandbox_started` event per sandbox with its id, size and attribution. Usage
and spending are on the organization's [Daytona Wallet](https://app.daytona.com/dashboard/billing/wallet) page (see
[Billing](https://www.daytona.com/docs/billing.md)); to group cost by attribution, keep those events and join their
`daytona_sandbox_id` with the sandbox ids there.

## Things to know

- **Commands** run as `root`, one process each, with their argv passed as is (no shell in between) and stdout and
  stderr kept apart. AgentEnv's own `sudo` prefixes are harmless.
- **Uploads** go through Daytona's file API in 4 MiB parts, joined in the sandbox and checked against their sha256.
- **No private network:** containers on different sandboxes reach each other through their public URLs.
- **Daytona Cloud only:** the v2 API has no custom API URL. For a self-hosted Daytona, stay on `agentenv-daytona<1`.

## Migrating from 1.x

2.0 moves from Daytona's v0 API to its v2 API. Nothing carries over: 2.x can't see or reconnect to sandboxes made by
1.x (reconnecting to one reports it as not found), and a run on 2.x creates new, empty v2 sandboxes. Upgrading
deletes no 1.x sandbox either; each runs until its own time-to-live, so let running ones finish or delete them in
the [Daytona v0 dashboard](https://app.daytona.io/dashboard) first. To stay on the v0 API, pin
`pip install "agentenv-daytona<2"` (1.x is capped below agentenv-framework 0.9.1353, which ships its own `daytona`).

| 1.x | 2.x |
|---|---|
| provider name `daytona`, `[sandbox.providers.daytona.config]`, `--sandbox daytona` | `daytona-v2`, `[sandbox.providers.daytona-v2.config]`, `--sandbox daytona-v2` (sandboxes report `type = "daytona-v2"`) |
| `target = "us"` | `region = "us"` (`target` is refused with an error naming `region`) |
| `snapshot = "my-dind"` | `image = "my-dind"`, a Daytona v2 image name or id (`snapshot` is refused with an error naming `image`); v0 snapshots show up as images and convert on first use |
| `base_image` default `daytonaio/sandbox:0.9.0`, user `daytona` with sudo | Daytona's default Linux image (Debian 13), user `root`; Docker 29 |
| host image built on first use and cached as a v0 snapshot | a named v2 image, `agentenv-host-<hash>[-<region>]`, built once per project and region |
| `dockerd` started by the provider | started by Daytona at boot; the provider waits for it |
| CPU in vCPUs, memory and disk in whole GiB | CPU in cores (vCPUs ÷ 2), memory and disk in MiB, fixed shape |
| any `timeout` (as whole minutes) | `timeout` in seconds, up to the plan maximum, or a `ValueError` |
| sandbox-wide `public = true` | each exposed port public; others private |
| hostnames or CIDRs (mutually exclusive), at most 100 hostnames / 10 CIDRs; Tier 3+ for egress lists | hostnames and CIDRs together, up to 128 entries; containers trust the egress proxy's CA |
| `agentenv-framework>=0.9.1322,<0.9.1353` | `agentenv-framework>=0.9.1332,<0.10` |
| `daytona[v0-sdk]>=2,<3` | `daytona>=2.15,<3` |

## Testing

```bash
pip install -e ".[dev]"
pytest                                   # unit tests, no network
DAYTONA_API_KEY=... pytest tests/integration_tests -v
```

The live tests create real sandboxes (and build the host image if the project lacks it), delete the sandboxes, and
fail if any are left.

## Development

```bash
python3.12 -m venv .venv && .venv/bin/pip install -e ".[dev]"
.venv/bin/ruff check . && .venv/bin/black --check . && .venv/bin/mypy agentenv_daytona && .venv/bin/pytest
```

## License

Apache-2.0. See [LICENSE](LICENSE).
