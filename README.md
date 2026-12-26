# dsh-session-guild

English | [中文](README.zh-CN.md)

Publish a commission from a DeepSeek Harness session to a fresh ordinary session:
it works out the detailed plan itself, does the work in its own context, and —
once the user in that session has confirmed the result — reports a summary back
as a background-job result, so the delegating session keeps only the goal and
the result. No user message is inserted into the client session.

> **Status: public beta (0.0.3).** `master` tracks the latest stable release;
> `<version>.x` branches (currently `0.0.x`) carry the latest development
> version. The 0.0.3 feature set lives on `0.0.x`; install it from the local
> path or publish it under the `beta` tag
> (the npm `beta` tag still points at 0.0.2 until then). The tool contract may
> still change between beta releases. 0.0.3 adds **remote nodes**: publish a commission to a DSH
> instance on another machine, keep it as a normal Session in that machine's
> sidebar, and receive the report and artifact references over SSE (Guild Server) or
> p2p status polling. It also carries files: files attached to the commission are staged into the
> agent, and report files can come back, locally or across machines. See
> [docs/remote.md](docs/remote.md).

## Glossary

- **commission** — one delegated task (not a fee); `commissionId` identifies it.
- **commissionClient (client)** — the session that publishes the commission.
- **commissionAgent (agent)** — the agent that handles the commission; it works
  inside the commission session.
- **commissionSession** — the fresh ordinary session created by
  `guild_publish_commission` to carry the commission.

## Standard subagent vs. a commission sub-session

A standard subagent needs the main session to finish the design and plan first;
the subagent mostly executes, humans rarely intervene, and the main session has
to carry all of that context. The Guild inverts that split:

| | Standard subagent | Contractor sub-session |
|---|---|---|
| Main session | completes the design and plan | fixes only the goal and requirements |
| Where the design is refined | main session | commission session |
| Human involvement | rare once delegation starts | can step in, direct, or do the work themselves in the commission session |
| Main-session context | large | relatively small |

Like an adventurers' guild: you publish a commission, the plugin opens a normal
session; the agent owns the execution plan and decides how to proceed,
then reports back following the reporting instruction in the commission text.

The default reporting discipline is to confirm the result with the user in that
session before reporting. Only explicit authorization in `commission` (for example
"无需确认，直接回报") skips that confirmation; put any other reporting requirement in the same text. The plugin
no longer appends or interprets a reporting mode; the delivered requirement is
exactly what the caller wrote.

These three do not compete: `workflow` sequences the steps, and any single step
can be a plain tool call, a subagent, or a published commission. A agent may run
its own workflow in turn. The one composition constraint is asynchrony: a commission
reports later (`guild_collect` deliberately does not block), so a workflow may
start a delegated step but should collect it in a later turn instead of waiting.

## Two scenarios

### 1. The work belongs to another workspace

The repo, plugin, service, or path the user names lives in another workspace.
Publish the commission there and let that workspace's own session read, run, and
edit; this session never reaches across, and receives only the summary.

### 2. This session does not need the details

The task stays in this workspace, but the session is already long, or you would
rather not follow the design and execution here. The commission opens a sub-session
beside this one in the same workspace: the plan, the file reads, and the edits
stay there, and only the goal and the summary stay here.

## Contract implementations (0.0.3)

Commission tools dispatch through an implementation registry. `local`, `p2p` and `guild-server` are bundled implementations; another plugin can inject the `sessionGuild` service and call `registerImplementation()` to add its own implementation. Implementations are registered by stable `kind` and a model-facing `label`, and each implementation receives a scoped API rather than the plugin's internal runtime. See [docs/contracts.md](docs/contracts.md).

## Remote nodes (0.0.3)

Install this plugin on both machines and they can publish commissions to each other.
The node still creates a normal Session: it appears in that machine's sidebar,
the user can open it, steer it, and change its permission. The plugin only moves
the requirement there and the report back.

Config splits into four sections: top-level `auth` (this node's signature
algorithm), `remote[]` (direct plugin↔plugin implementations and inbound trust),
`guildServer[]` (Guild Server implementations), and `receiver` (the receiver-side
inbound route). The publisher fills `remote[]`; the receiver enables its
`receiver` section (one side is enough for one-way publishing):

```yaml
# publisher (Guild Server)
- id: session-guild
  config:
    auth: ed25519                                  # this node's signature algorithm: ed25519 (default) or rsa
    receiver:
      enabled: true
      nodeId: guild-server
      nodeName: dev
      privateKeyFile: $DSH_HOME/session-guild/node-key.pem
      listen: true                                 # the Guild Server also receives the desktop's first commission
    remote:                                        # direct implementation: url to call it, publicKey to trust it inbound
      - id: winbox
        name: renderbox
        url: http://<desktop-ip>:3080              # the return commission needs the desktop's address
        publicKey: <win node-key.pub>

# receiver (desktop)
- id: session-guild
  config:
    auth: ed25519
    receiver:
      enabled: true                                 # needs a publicKey in remote[] or a guildServer[] entry
      nodeId: winbox
      nodeName: renderbox
      privateKeyFile: C:/Users/<you>/.dsh/session-guild/node-key.pem
      listen: true                                  # the desktop opens a LAN port
    remote:                                         # one table: outbound implementation + trusted node
      - id: guild-server
        name: guild-server
        url: http://deepseek-harness.hanbernate.internal
        publicKey: <Guild Server node-key.pub>

# Guild Server implementation (optional): lives in guildServer[], url required, no public key
- id: session-guild
  config:
    guildServer:
      - id: guild
        name: guild
        url: https://guild.example.com
```

Identity is **1 private key + n node public keys**: the private key stays on
this node (`node-key.pem`, 0600) and its algorithm comes from the top-level
`auth` (`ed25519` or `rsa`); `remote[].publicKey` / `publicKeyFile` are the
the nodes' public keys. Requests are signed outbound and verified inbound; there is
no shared token and no secret to send to a node. Signing uses Ed25519 or RSA
(RSA-PSS/SHA-256, 2048 bits) from `node:crypto` — only the two algorithms Node
still recommends are accepted, and no algorithm is hand-written (Node built-in,
no extra dependency); verification dispatches on the node public key's own
type, so the two sides may pick different `auth` values and the wire carries no
algorithm field. Any other `auth` value is a configuration error that disables
the remote features outright (no silent downgrade). Every signed request
carries `X-Guild-Node`, `X-Guild-Auth` (`<METHOD>.<path+query>.<bodyhash>.<timestamp>`),
`X-Guild-Nonce` (a fresh high-entropy base64url string per request), and
`X-Guild-Signature` (signature over `<X-Guild-Node>.<X-Guild-Auth>.<X-Guild-Nonce>`).
The receiver records used nonces per node and rejects a replay within the
timestamp window; a missing or malformed nonce is rejected. File limits
(`receiver.maxFileBytes`, `receiver.maxFilesPerSet`, `receiver.maxFileSetBytes`)
are local policy: the sender pre-checks its own values and the receiver
re-checks the same request against its own; no capability exchange is
involved. See [docs/remote.md](docs/remote.md) §2.
Direct plugin↔plugin mode stays symmetric: both sides configure the other's
public key, the plugin's own `/identity` remains available, and both directions
verify signatures. A Guild Server implementation lives in `guildServer[]`: `url` is
required and public keys are rejected (the old `server: true` / "missing
public key" inference has been replaced by which table the entry lives in — a
`server` marker inside `remote[]` is an error and drops the entry); the plugin
connects outbound to the server's HTTP/SSE endpoint and the server never calls
back. Wire identity payloads (`/identity`, the SSE `ready` frame, and the
publish `client` block) carry a free-text `description`
(`receiver.description`, defaulting to `nodeName`); there is no `capabilities`
object. The plugin never sends a `guild` block: a direct implementation falls back to
the authenticated `X-Guild-Node` for report attribution metadata, while a guild
server adds its own `guild` when it forwards the request. The host contract
helpers in `lib/shared/compat.js` (`compat` namespace, an internal module with no
package subpath) are local host probing, unrelated to the remote wire.
Direct implementations use `GET /workspaces`, `POST /commissions` and `POST /commissions/status`
(batch query by commissionIds, returning full commission content). A Guild Server implementation uses the server contract's ten
endpoints: `POST /availableNodes`, `POST /workspaces`, `POST /commissions/publish`,
jsonbom `POST /commissions` queries, append/resume, the receiver's
`POST /commissions/{commissionId}/report`, `GET /events`, `POST /blobs` and
`GET /commissions/{commissionId}/blobs/{digest}`; it never receives `/commissions/status`,
`/health` or a cancel route from this plugin. Every `ready` frame first
republishes this node's workspaces with `POST /workspaces` (full replacement,
id/title/description/descriptionUpdatedAt only), then runs one `POST /commissions` reconciliation. Every guild-server response is the unified
`{code, error, traceId, data}` envelope (success is `code: ""`), requests carry
no `protocol` field, and the Guild Server generates the `commissionId`; idempotency is
`origin + request content hash` (`data.duplicate: true` on replay).
`availableNodes` accepts an optional `group` filter and returns each node's
`groups`; a workspace is `{id, title, description, descriptionUpdatedAt?}` (description timestamps are UTC ISO-8601 and are read/passed through from the workspace description provider), and its `id` is the
`nodeId/remoteId` routing key. The plugin strips the `nodeId/` prefix for the
compatible workspace `id` shown in `guild_list_workspaces`, and exposes the full
key as `routingId`; `guild_publish_commission` accepts either
`<node>/<workspaceId>` or `<node>/<routingId>` (for example `S/N1/main`) and
restores the server's routing key on the wire. When several workspaces behind one
server match an unqualified selector, publish fails with every candidate listed
instead of silently taking the first.
The code is split by implementation:
`lib/local/tools/`, `lib/p2p/tools/` (direct routes plus append/resume) and `lib/guild-server/tools/` (the guild-api v1
contract), aggregated by `lib/local/localTool.js` (`localTool`),
`lib/p2p/p2pTool.js` (`p2pTool`) and `lib/guild-server/guildServerTool.js`
(`guildServerTool`); `lib/tools/*` are the public entry tools that dispatch, and shared
dependencies live in `lib/shared/` and `lib/runtime/`. The receiving side of a guild-server commission
opens the same `/events` stream and handles `commission.assigned`, `commission.appended`,
`commission.resumed`; it reports only through
`POST /commissions/{commissionId}/report`.
`guild_publish_commission` also accepts an optional ACL `group` and `access` mode.
The server resolves an omitted group to the publisher's primary group; the
effective values are read back from `POST /commissions` (`Commission.group`,
`Commission.access`), not from the publish response. `access` is a three-digit octal
string for owner/group/other (each digit's 4/2/1 bits mean read, append/steer/cancel,
claim/execute) and defaults to `750`. This ACL is separate from the
sandbox `sandboxPermission`; the granted preset has no wire outlet, so the plugin never
stores or returns the request hint as a granted value — it is only written into the
delivered commission text for the target node to judge.

`listen.host` may be omitted (the plugin picks the first non-loopback IPv4,
preferring a private range) and `listen.port` defaults to the DSH web port 3080.
When set, `listen.host` must be one concrete unicast address — a wildcard such
as `0.0.0.0` or `::` is a configuration error. `remote[].url` names the other
machine's address. Once both profiles trust the other side's public key, have
the desktop publish the first commission to the Guild Server; the Guild Server replies with a return
commission and the pair is verified. The desktop host's own web server
is loopback-only, so a desktop receiver must set `receiver.listen`; a `dsh web`
receiver needs no `listen`.
`guild_list_workspaces` then lists local and remote workspaces side by side
(remote rows carry a `node` reference and only the workspace **name** — a node never
sees this machine's filesystem paths, and only the workspaces its
declared scopes expose), and `guild_publish_commission` accepts
`workspace: "winbox/<workspaceId>"`. The receiver never inherits the
publisher's permission: the commission session always starts at the
**receiver's** default, and an explicit `sandboxPermission` is only a statement of what
the work needs — the person there escalates when it is actually required. The
`receiver.allowedWorkspaces` is only the **exposure** list; which
trusted node may publish into which workspace is written in that machine's
`guild-receive` skill (override it under `<project>/.dsh/skills/` or
`~/.dsh/skills/`), so the correspondence is judged there, not enforced as a
transport rejection. Guild Server reports arrive on the publisher's outbound SSE link; p2p reports are
collected by status polling (`pollIntervalMs`, default 60s) or `guild_collect`. A
disconnected node leaves the commission `in_progress` and is reconciled later — never
failed automatically. `guild_report` gains `outcome` (`ask`/`accepted`/`declined`/`completed`),
`reportSeq`, and `artifacts`: `ask` sets one pending question without changing the
commission/acceptance state (the client answers with `guild_append`, no new round);
`accepted` moves acceptance from `pending` to `accepted` (once per round, and remote
reports must `ask` or `accepted`/`declined` before `completed`; local keeps direct
terminal reports); `declined` can carry `suggestedWorkspace` and
`workspaceDescriptionUpdatedAt`; only `completed` supports `artifacts`/`files`.
`reportSeq` is monotonic per `(commissionId, round)`; duplicates are idempotent and a
terminal report settles once. `files` is the transport layer: tools carry only file
references with one `location: { protocol, extra? }`, and the receiving node pulls the
bytes through the registered file protocol (`local`, direct-p2p commission blob store,
Guild Server cache, or a protocol added by another plugin). `artifacts` names the
delivered files as `{ file, description? }`, where `file` is an index into the same
report's `files`; the report input still identifies an artifact by its absolute path,
which is automatically added to `files`. Protocol-specific data stays in `extra` and is
not validated by the tools; multiple backups are handled inside the protocol
implementation. Text (summary and artifact references) travels on Guild Server SSE
(p2p uses status polling); attachment bytes never do.

Remote publish has no plugin confirmation card: choose the target interactively
first (call `guild_list_workspaces`, present candidate nodes/workspaces with
descriptions as choices, allow follow-up questions and changes), then call
`guild_publish_commission` with a required remote `routingReason` and
`routingSource: user_selected | model_inferred` (default `model_inferred`; no
`rule` or `confirmedByUser`). The routing block is persisted in `extra.routing`
and shown in the receiver's delivery text. `requireApproval` remains local-only.
The receiving workspace's `description` and `descriptionUpdatedAt` are shown in
that delivery text so the receiver can judge capability and responsibility;
`declined` may return `workspaceDescriptionUpdatedAt` to ask the client to call
`guild_list_workspaces` again. Description writes belong to the external workspace
description provider, not this plugin.

Acceptance rules live in the `guild-receive` skill, which ships inside the
package: at load time the plugin registers `guild-workflow` (how the tools fit
together), `guild-p2p` (direct pairing and troubleshooting), `guild-server` (Guild Server setup
and troubleshooting), and `guild-receive`
(acceptance policy) on the host skill registry, reading their bodies from the
packaged `skills/` directory. Installing the plugin installs the guidance and
disabling it removes the guidance again — nothing is copied into a skills
directory. There is no receiver-only tool set and no `guild_pair`; pairing is
configuration. See [docs/remote.md](docs/remote.md) for the protocol,
auth/permission contracts, security, network conditions, lifecycle, and the
two-instance end-to-end record.


## Requirements

- Requires **DSH ≥ 0.3.0-rc.1** (Node.js ≥ 24.22.3); this package **0.0.3** adds remote nodes and file transfer on top of local per-commission model selection, follow-up rounds, and byte-budgeted commission titles
- No runtime npm dependencies today; dependency adoption follows DSH's policy — prefer a maintained package over hand-rolled infrastructure when it genuinely removes owned code and tests (see [docs/architecture.md](docs/architecture.md#依赖政策))
- Requires the DSH `permission-presets` plugin (`ctx.permissionPresets`)
- Reports travel through the DSH background-job plugins (`@deepseek-ai/dsh-jobs` + `@deepseek-ai/dsh-tool-jobs`);
  without them the plugin falls back to message delivery
- No new commands or UI to learn; the assistant uses the plugin on your behalf
- Bundled skills need the host `skills` registry. Without it the plugin logs one
  warning and behaves exactly as before; tool descriptions still carry each
  tool's own contract.
- A remote receiver needs `ctx.webServer` **or** `receiver.listen`: `dsh web` reuses its web server, while the desktop app opens its own fixed LAN listener; a composition with neither cannot receive commissions
- A remote publisher needs `sessionController`; the shipped headless profile does
  not mount it, so only workspace discovery works there
- Every registered workspace can host a commission by default

Two sides of one relationship: the **client** session posts the commission; the
**agent** sub-session executes it.


## How it works after installation

```
Your session (client)                     Target workspace (agent)
─────────────────────                     ────────────────────────────
You describe the commission
  │
  ├─ a normal session is opened there ──▶ appears in that workspace's sidebar
  │  (read-only by default)                owns its own execution plan
  │
  │                                        you switch on write access there
  │                                        the agent does the work
  │
  │                                        the result is shown to you there
  ◀──────── summary settles a job ───────── you confirm, then it reports
  │
  the commission is marked completed
  you continue with the result
```

1. Ask your assistant to publish the commission. Name the repo, plugin, service, or
   path; if the target is ambiguous, it lists the registered workspaces first.
2. A fresh **ordinary session** is created in that workspace and titled
   `📜 <title>（来自 <source workspace>）` (full-width parentheses, with the
   Chinese word 来自 meaning "from"), where the title is the publishing model's
   `title` argument. It is not a hidden sub-agent: you can open it, talk
   to it, and change its permission at any time.
3. The agent starts **read-only by default**. How it plans and executes is
   its concern; when it needs write access, it asks, and you grant it in that
   session.
4. When the work is done the agent shows the result in its own session and
   waits for your confirmation. Once you confirm, the report settles a
   background job on your session: `job_output` returns the summary, or
   `guild_collect` reads it later. No user message is inserted, and you keep
   working in the original session. Until then the commission stays `in_progress` —
   that is a normal state, not a failure.
   The commission is complete; you keep working in your original session.

Several commissions can be in flight at once. Each workspace has its own files
and state; commissionSessions are independent of each other.

## Choosing the model, and follow-up rounds

Since 0.0.2 a commission can name the model the agent must use:

- `guild_publish_commission` takes optional `provider`, `model`, and `reasoningEffort`.
  The agent's first model step uses that route, and the **deployment default
  model is not changed** (the plugin selects at Agent level, not through the
  call that saves a new default).
- An unavailable route fails the publish before the requirement is delivered,
  and the error carries the session id — a commission never runs on the wrong model.
- Only a host without Agent-level selection falls back to
  `sessionController.selectModel`, whose deployment-default side effect is
  stated in the returned `notes`; a host with neither capability refuses a
  publish that names a model.
- Model selection is **local-only**. A remote publish rejects
  `provider`/`model`/`reasoningEffort` and always uses the target node's
  deployment default; the remote wire carries no `selection`.

`guild_append` is how you ask for more:

- While the commission is `in_progress`, the follow-up is only delivered (steering):
  no new job, and the round does not change.
- When it is `completed`, the append opens round N+1: a new report job is
  registered first, the commission is reopened, and only then is the message
  delivered. The next `guild_report` sends that round's summary to the new
  job, so `job_output` returns the new answer.
- An archived agent refuses the append with the executable path: resume it
  first with `guild_resume` naming the commission's `commissionIds` (a `completed` commission
  is restored that way too — restore and wake only, no status change), then
  append again.
- One report per round; `cancelled`, `failed`, and `declined` commissions cannot be
  appended — no open round or resume path remains, so publish a new commission.

The motivating use: a main session delegates a code review to a read-only
sub-session running the main session's model, then appends follow-ups to the
same sub-session and collects each round's report.

## Commission status is not session status

A commission stays **in progress** until the agent reports back. The
agent being idle, waiting for the user's confirmation, waiting for
permission, interrupted, or archived does **not** complete it. Only the
agent's report does.

Nothing resumes automatically after a DSH restart. When you want to continue,
ask your assistant to resume the open commissions; archived commissionSessions are
restored from the archive rather than recreated. The archived agent of a
`completed` commission can be restored the same way when you name its commission id —
the restore only prepares the next `guild_append` and never reopens the round.

## Configuration

Config lives in the profile patch for the plugin row:

```yaml
- id: session-guild
  config:
    defaultPermissionPreset: read-only   # default; null inherits the caller permission
    titleMaxBytes: 80                    # byte budget for the commission session title
    requireApproval: false               # true shows a confirmation card
    approveAppend: false                   # true confirms every follow-up
```

| Key | Default | What it controls |
|---|---|---|
| `defaultPermissionPreset` | `read-only` | Initial permission of the commission session. `null` inherits the caller's current permission. |
| `titleMaxBytes` | `80` | UTF-8 byte budget for the commission session title. The `（来自 …）` attribution gives way first; the title itself is cut only after it is gone. Keep it equal to or below the deployment's `session-title` `maxTitleBytes`. |
| `requireApproval` | `false` | Whether to show a confirmation card before opening the commission session (local implementation only; remote targets use model/user interaction instead). |
| `approveAppend` | `false` | Whether to confirm every follow-up message sent to a agent. |
| `pollIntervalMs` | `60000` | Direct p2p status polling interval in milliseconds; Guild Server links use SSE. A `remote[]` entry may override it. |
| `auth` | `ed25519` | This node's signature algorithm; only `ed25519` and `rsa` (RSA-PSS/SHA-256, 2048 bits) are accepted. Any other value is a configuration error that disables the remote features outright — no silent downgrade. |
| `remote` | `[]` | Direct plugin↔plugin implementations and inbound trust. Entry fields: `id` (required, letters, digits, `.`, `_`, `-`), `name`, `url` (optional — without it the entry can only be trusted inbound), `publicKey` / `publicKeyFile` (optional — without it the entry can only be called outbound), plus `path` (base prefix, default `/guild/v1`), `paths` (per-endpoint full path overrides), `pollIntervalMs` (p2p status polling override; default top-level `pollIntervalMs` = 60000), `timeoutMs`, `connectTimeoutMs`, `idleTimeoutMs`, `reconnectMinMs`, `reconnectMaxMs`, `autoConnect`, `insecure`, `caFile`. At least one of `url` and `publicKey` is required. `workspace` selects a target as `nodeId/workspaceId`; see [docs/remote.md](docs/remote.md). |
| `guildServer` | `[]` | Guild Server implementations. Same network fields as `remote`, but `url` is required and `publicKey` / `publicKeyFile` are rejected (a Guild Server never calls this node back). The `server: true` marker was replaced by which table the entry lives in. See [docs/remote.md](docs/remote.md). |
| `receiver` | `{enabled:false}` | The receiver-side inbound route: `enabled`, `nodeId`, `nodeName`, `description`, `privateKeyFile` (default `$DSH_HOME/session-guild/node-key.pem`, 0600), `path` (base prefix, default `/guild/v1`), `paths` (per-endpoint full path overrides), `listen` (`true` or `{host,port,tls:{certFile,keyFile}}`; omitted means reuse `ctx.webServer`), `allowedWorkspaces` (entries are workspace ids or `{ id, description, descriptionUpdatedAt? }`; exposed p2p/server workspaces and remote `guild_list_workspaces` rows carry `description` and optional `descriptionUpdatedAt`), `maxBodyBytes`, `maxArtifacts`, `maxFileBytes` (64MiB), `maxFilesPerSet` (20, ≤100), `maxFileSetBytes` (256MiB), `fileTimeoutMs`, `acceptFiles`, `maxBlobBytesPerCommission` (2GiB, direct p2p store only, durable with no TTL or plugin prune), `maxBlobBytesTotal` (direct p2p blob store's global total capacity quota across commissions; positive integer, default 8GiB = `8 * 1024 * 1024 * 1024`), `blobDir`, `tempDir` (temporary download/staging root; defaults to the system temp dir and is cleaned by the system or external tooling), `ledgerTtlMs`, `ledgerFile`. `enabled: true` requires at least one `remote[]` entry that carries a public key or a `guildServer[]` implementation; a desktop adds `listen` to open its own LAN port. See [docs/remote.md](docs/remote.md). |

When `receiver.nodeId` is omitted, it defaults to the SHA-256 hash (64 lowercase
hex characters) of local hardware facts plus the generation timestamp. The first
id needed by a remote feature is stored at `$DSH_HOME/session-guild/node-id`
(0600) and reused across restarts; a configured id is never replaced. When
`receiver.nodeName` is omitted it defaults to the machine's server name
(`os.hostname()`).

Configuration problems are logged one by one under four lists: `configErrors`
(top level, including duplicate ids across the two tables), `remoteErrors`,
`guildServerErrors`, and `receiverErrors`. `receiver.trustedNodes` is derived
from the `remote[]` entries that carry a public key, and this node no longer declares
a permission ceiling: the receiving session judges each commission against the
`guild-receive` skill.

Commission text and report summaries have no plugin-side length limit: the model
decides how long they need to be. The host's own tool-output policy still bounds
what a single tool result shows to the model.

The permission is written once, when the agent is created. After that, the
commission session's permission is yours to change.

## Limitations

Read these before relying on the plugin in production.

- **A report is a background job result, not a message.** Publishing registers
  a `guild-commission` job owned by your session and returns immediately, so your
  session stays idle while the agent works. When the agent reports,
  the job settles: `job_output` returns the summary, `guild_collect` can read
  it later, and no user message is admitted. The job must belong to a live
  session, counts against that session's background-job limit, and keeps the
  session from being archived until it settles. Hosts without the `jobs`
  service fall back to the old message delivery (configure `reportDelivery`).
  Reloading the plugin's code (HMR) rebuilds the plugin instance, but the
  settlement map is shared through the application root, so the new instance
  still settles a job its predecessor registered. If a `completed` commission
  still has a `running` job (a zombie left by an older version or a different
  application root), `guild_collect`'s `notes` names the job and `job_kill`
  frees the slot — it cannot alter the completed commission record.
- **A commission completes only when the agent reports.** If the
  agent finishes but does not report, the commission stays in progress;
  neither idleness nor archiving changes it.
- **No automatic resume.** After a restart, nothing is woken or replayed. You
  must ask for the open commissions to be continued.
- **One terminal report per round; a follow-up opens the next round.** `ask`/`accepted` are in-round events (they do not settle the job; `guild_append` answers a pending question without opening a new round). While a commission is
  in progress an append only steers. After a report, an append reopens the
  commission for round N+1 with a fresh report job, so the agent can report
  once more; a repeated report for the same round is refused. A `cancelled`,
  `failed`, or `declined` commission cannot be appended — no open round or
  resume path remains, so publish a new commission instead.
- **Contractors start read-only.** You must grant write access in the
  commission session, or set `defaultPermissionPreset` to a writable preset.
  The plugin never bypasses the sandbox or approval policy.
- **Local commissions start without a confirmation card by default.** Any registered
  workspace can be a target. Set `requireApproval: true` if that is too
  permissive for local publishing. Remote publishing never shows this card;
  target selection happens through the model/user interaction in `guild-workflow`.
- **Cross-session commission publishing needs host services.** `permissionPresets` is
  a hard dependency; without the DSH `permission-presets` plugin the Guild does
  not mount. All Guild tools are registered at mount; a headless or minimal
  deployment without `sessionController` can still list workspaces but cannot
  publish or manage commissions. `workspaceRegistry` is only needed for local
  operations: without it `guild_list_workspaces` returns no local workspaces,
  while remote discovery and publishing still work.
- **The current workspace is a valid target.** A commission published there opens a
  sub-session beside this one, which is how a long task leaves the main
  session's context. That sub-session shares the same checkout and the plugin
  does not detect concurrent edits to the same files; keep the two off each
  other's work.
- **Model selection degrades by host capability (0.0.2).** Agent-level
  selection leaves the deployment default alone; only the
  `sessionController.selectModel` fallback rewrites it (the notes say so). A
  host with no model directory cannot pre-check a route and says so in the
  notes; a host with no selection capability at all refuses a publish that
  names a model instead of silently running the default.
- **No plugin-side length caps.** Commission text and report summaries are as long as
  the model makes them; the host's own tool-output policy still bounds what a
  single tool result shows to the model.

See [docs/limitations.md](docs/limitations.md) for the detailed limitations.

## Compatibility

| DSH range | What works |
|---|---|
| 0.3.0-rc.1+ | Full: tools always available with per-`execute()` ownership checks, live agent status, archive restore, archive cascade |

The plugin probes live host services for the 0.3.0-rc.1+ contract instead of
reading a version string. See [docs/compatibility.md](docs/compatibility.md) and
the measured [COMPATIBILITY.md](COMPATIBILITY.md) matrix.

## Installation

Branch convention: `master` carries the latest stable release; `<version>.x` branches (currently `0.0.x`) carry the latest development version. Deploy stable from `master` or the npm release; develop and test against the version branch.

Install the public beta from npm, or link the `0.0.x` directory for development:

```bash
dsh plugin --profile <name> add dsh-session-guild@beta
# or, from a checkout:
dsh plugin --profile <name> add /path/to/dsh-session-guild/0.0.x
```

Enable it for the profile. The workspace registry and session services are
provided by the Harness; no separate configuration is required.

`0.0.2` is the first public beta and `0.0.1` was never published; `0.0.3` is the current beta and adds remote nodes. Existing
installations keep working without the new arguments; a client that passes
`provider`/`model` for a local commission, relies on follow-up rounds, or expects the byte-budgeted commission title needs
`0.0.2` or newer, and remote nodes need `0.0.3`. See the
[compatibility notes](COMPATIBILITY.md) for the exact version boundary.

## Development

```bash
node --test
npm run check
```

The code is split so each tool can be reviewed on its own:

- `index.js` — entry point, service resolution via `ctx.get(...)`, and runtime assembly
- `lib/tools/register.js` — tool set, registration lifecycle, mount; the archive cascade is subscribed by `lib/local/lifecycle.js`
- `lib/tools/` — one file per tool
- `lib/local/localTool.js`, `lib/p2p/p2pTool.js`, `lib/guild-server/guildServerTool.js` — implementation tool aggregators
- `lib/shared/compat.js` — host contract helpers (internal `compat` namespace; not exported as a package subpath)

## Releasing

Pushing a `v*` tag publishes the package through GitHub Actions
([.github/workflows/publish.yml](.github/workflows/publish.yml)):

1. Bump `version` in `package.json` and commit it.
2. Create and push the matching tag:
   `git tag -a v0.0.3 -m "dsh-session-guild 0.0.3" && git push origin v0.0.3`.
3. CI checks the tag against `package.json`, runs the tests, then publishes.

The npm dist-tag defaults to `beta`, so a tagged beta cannot replace `latest`.
Set the repository variable `NPM_DIST_TAG=latest` before a stable release.
Exception: npm's staged publishing for a brand-new package promotes the first
reviewed version to `latest` as well, so the very first release may appear on
both tags.
Publishing needs an `NPM_TOKEN` repository secret: a granular access token with
read/write access to this package and 2FA bypass enabled (or an Automation
token). The workflow also generates npm provenance, so the published version
links back to this repository and commit.

## Documentation

All files under `docs/` are written in Chinese; this English README is the
default package entry.

- [docs/conventions.md](docs/conventions.md) — terminology, module, tool-contract, and verification conventions for 0.0.x
- [docs/contracts.md](docs/contracts.md) — contract implementation point: registering third-party implementations and the built-in local/p2p/server ones
- [docs/modules/tools.md](docs/modules/tools.md) — tool reference, visibility, registration, and bundled skills
- [docs/lifecycle.md](docs/lifecycle.md) — commission/session lifecycle, archive, resume
- [docs/architecture.md](docs/architecture.md) — module map, call graph, and the state model
- [docs/modules/](docs/modules/) — per-directory file inventories: shared, tools, local, p2p, guild-server
- [docs/compatibility.md](docs/compatibility.md) — host contract, capability probing, and degraded behavior
- [docs/remote.md](docs/remote.md) — remote commissions: config, protocol, security, network conditions, and deployment self-check
- [docs/limitations.md](docs/limitations.md) — detailed limitations
- [docs/adrs/](docs/adrs/) — architecture decision records: why decisions were made (docs above keep only the final state)
