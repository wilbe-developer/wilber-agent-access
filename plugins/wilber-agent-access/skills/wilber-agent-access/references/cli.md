# Wilber CLI reference

## Authentication and diagnostics

```bash
wilber auth login
wilber auth login --audience founder
wilber auth login --audience captain
wilber auth status
wilber auth logout
wilber whoami
wilber doctor
```

`wilber auth login` opens Wilbe in the browser and stores the OAuth grant in macOS Keychain when available. `WILBER_ACCESS_TOKEN` is supported for temporary and automated sessions. Never pass a token as a command-line argument. Use `wilber auth login --manual` only when browser authorization is unavailable and an administrator explicitly approves the compatibility fallback.

For founders and Captains, select the matching `--audience` command. Keep the task running while Wilber checks approval automatically. If the task was interrupted or approval timed out, run the same login command again to start a new request. Use `wilber auth login --help` for the role choices and recovery steps. The browser shows the signed-in identity and a permission checklist. Approval creates a narrow connection bound to the configured Wilber endpoint. The latest plugin upgrades eligible existing connections in place and automatically rotates short-lived access credentials while used. After 90 days without renewal, sign in again. An update does not restore revoked or previously expired connections. The local MCP proxy shares it. Use the MCP tools returned for that connection rather than team-only CLI workflow commands. Revoke access in Profile Settings > AI access; `auth logout` only removes the device's stored credential.

## Grok Bot and direct tools

Team members on Grok Bot use the absolute `/workspace/wilber/bin/wilber` launcher, with their private account-wide authorization. Run the same live MCP operations exposed to other clients:

```sh
/workspace/wilber/bin/wilber tools list
/workspace/wilber/bin/wilber tools call wilber_access_get
/workspace/wilber/bin/wilber tools call <advertised-tool> --arguments-file <private-json-file>
```

The CLI refuses a tool absent from the current connection's live list; server permission checks and review requirements apply on every call. For secret handoffs, account exports and file preparation use the dedicated commands so private material is handled through their established mechanisms. See [Grok Bot private skill setup](grok-bot.md) for installation, same-computer OAuth and fresh-chat verification.

## Workflows

```bash
wilber workflows list
wilber workflows inspect <workflow-key-or-id>
wilber workflows export <workflow-key-or-id> --out <directory>
wilber workflows fork <workflow-key-or-id> --out <directory> [--name <name>]
wilber workflows validate <directory>
wilber workflows propose <directory> --yes
```

`export` produces a read-only local snapshot. `fork` creates the member's private no-effect draft and materializes it locally. `validate` synchronizes changed files to that draft before running server-side validation. `propose` validates again, then submits the draft for Jesse's review.

Use `--json` when structured output is needed. Use `--force` only when the requested output directory may be replaced safely.

## Demand research

```bash
wilber demand campaigns
wilber demand campaign <campaign-id>
wilber demand search "query" [--campaign <id>] [--grade <grade>] [--limit <n>]
wilber demand person <id>
wilber demand person-pipeline <id>
wilber demand campaign-events <campaign-id> [--channel <channel>] [--direction <direction>] [--event-type <type>] [--query <text>]
wilber demand source-routes <campaign-id> [--status <status>] [--lane <lane>] [--query <text>]
wilber demand institutional-routes <campaign-id> [--status <status>] [--lane <lane>] [--query <text>]
wilber demand institutional-route <campaign-id> <route-id>
```

These commands return only the caller's permitted projection. The standard public-source search remains contact-safe. Members with `data.demand.read_campaign` can also inspect complete Build Week campaign records, including source routes, campaign contact details, outreach messages, replies, institutional distribution and the matching Wilbe platform cohort. This does not provide general Gmail, Slack or LinkedIn account access, credentials, or unrelated conversations.

For campaign-related information not yet represented in the projection, submit a read-only collation request:

```bash
wilber request campaign-context --question "What happened across the Oxford institutional campaign?" --campaign <campaign-id>
```

The Mac mini may use authorised Global Demand, Wilbe platform, Attio and Notion context for that campaign. It cannot change those sources or read unrelated CRM, workspace, inbox, Slack, LP, fund or investment records. Check the returned request with `wilber request status <request-id>`.

Before presenting named contacts or institutional routes as current or outreach-ready, request bounded relationship verification:

```bash
wilber request relationship-context --question "Who should we contact now, and should we coordinate first?" --subjects "ECRI|Henry Royce Institute" --campaign <campaign-id>
```

Separate multiple subjects with `|`. The Mac mini checks current Attio context first and may use relevant Jesse work-email, campaign, platform, or Notion evidence only for those named subjects. It returns relationship ownership, prior routing advice, the current contact route, source coverage, and unresolved uncertainty. It cannot change any source or provide broad CRM or mailbox access.

## Bounded work

```bash
wilber request submit --capability research --objective "Objective"
wilber request status <request-id>
wilber request continue <request-id> --instruction "Missing input" --client-request-id <stable-id>
```

Allowed capabilities are `research`, `workflow_experiment`, `data_question`, and `process_improvement`. A request does not authorize external effects.

Wilber administrators can start an isolated durable task for an exact workflow:

```bash
wilber request admin-submit --workflow <workflow-key> --objective "Objective" --mode read_only
wilber request admin-submit --workflow <workflow-key> --objective "Objective" --mode workflow_authorized --workspace wilbe_process
```

The approved workspace values are `none`, `wilbe_process`, `wilbe_cos`, and `shared_skills`. Use `wilber-cos-general` only when no narrower workflow applies. `workflow_authorized` permits only the requested effects allowed by the canonical workflow and its normal gates.

## Approved media credentials

Special Projects members normally receive `media.credentials.read` as part of the approved media lane. Confirm the live permission before installing the shared media credentials:

```bash
wilber media credentials install
wilber media credentials status
```

Use `--accounts opus,descript,youtube` to choose a subset and `--force` only when the member has asked to replace an existing local installation. The command creates a short-lived device key, receives an encrypted package from the Mac mini, decrypts it locally, writes private `0600` files, and immediately erases the server-side ciphertext. The private device key is never written to disk. Never print or read back the installed values into the conversation.

Opus and Descript variables are installed in `~/.config/wilber/media/credentials.env`. Load them for a local shell command with:

```bash
set -a; source ~/.config/wilber/media/credentials.env; set +a
```

YouTube OAuth files are installed under `~/.wilbe/youtube/`. Their scopes are limited to YouTube and read-only YouTube Analytics.

## Private files and account exports

Use Node.js 22 or newer for private file transfer.

Use the preparation tool returned by your current connection to obtain the exact task, conversation, revision and instruction fields. Put those reviewed fields in a local JSON file, then run:

```sh
wilber files upload ./material.pdf --prepare-tool wilber_build_material_prepare --arguments-file ./reviewed-target.json --request-id <stable-uuid> --reviewed
wilber files upload ./attachment.pdf --prepare-tool wilber_community_file_prepare --arguments-file ./reviewed-message-target.json --request-id <stable-uuid> --reviewed
wilber files upload ./demo.mp4 --prepare-tool wilber_community_forum_file_prepare --arguments-file ./reviewed-forum-target.json --request-id <stable-uuid> --reviewed
wilber account export --output ./private-account-export.json
```

The transfer derives the file's name, MIME type, byte count and hash, and handles its narrow storage capability privately. Use `--mime-type` when a file's type cannot be inferred. Never paste a signed upload URL, token or base64 file into chat. A verified upload is ready to attach; it does not send a message or publish a post. Use its upload ID in the separately authorised message or forum tool. Forum media retains the platform's public storage and needs an explicit public-sharing acknowledgement before transfer.

Resume an interrupted transfer with its unchanged file, target arguments and request ID. A changed action needs a deliberately new ID. Account exports stop if the underlying data changes while paging and remove incomplete files. Existing output files are preserved unless `--overwrite` is explicitly supplied.
