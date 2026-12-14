# Wilber Agent Access

Current release: [Wilber Agent Access 0.12.0](https://github.com/wilbe-developer/wilber-agent-access/releases/tag/v0.12.0), for founders, Captains and team members using Claude Code or Codex.

This is the official Wilber Agent Access marketplace. It installs the Wilber skill, CLI, and secure live connection in a supported personal agent client. The repository contains no Wilber credentials, workflow data, or access authority.

## First-time setup in a browser

Start at [Wilbe Profile Settings → AI Access](https://app.wilbe.com/profile?tab=ai-access). Copy the setup prompt into Claude or Codex. The prompt uses the matching setup path for that chat, then verifies your Wilbe identity and permissions.

- **Claude, for Wilbe team members:** In [Claude Connectors](https://claude.ai/customize/connectors), add a custom connector named **Wilber Team** with `https://app.wilbe.com/api/wilber/mcp`. Use OAuth with **Automatic registration (DCR)** if asked. Sign in with your own Wilbe account, approve the connection, and enable the connector in the chat. Claude Code can start setup with `claude mcp add --web wilber https://app.wilbe.com/api/wilber/mcp` where that command is available. Ask Claude to run `wilber_access_get` in the intended chat. No local helper is needed for the hosted tools.
- **Codex in a browser or a Cloud task:** The marketplace install below uses a local helper and does not connect Cloud. Use the hosted Wilber Team connection only if ChatGPT Plugins makes it available to your account, or if your account offers **Add custom MCP server** and lets you add the URL above with OAuth. If that option is unavailable or won't connect, use Claude's browser setup or Codex desktop with **This computer**. An Installed label is not proof of a connection.

The hosted package in `distribution/wilber-team-hosted` is for private compatibility testing. It is not a public directory listing, and importing it does not grant access to the connector. The existing marketplace entry and its local sign-in are unchanged. Founders and Captains should keep using their existing role-specific setup below.

## Install with Claude Code

```bash
claude plugin marketplace add wilbe-developer/wilber-agent-access
claude plugin install wilber-agent-access@wilbe
```

Or ask Claude in a local Claude Code Desktop task:

> Install Wilber Agent Access from Wilbe's official marketplace at https://github.com/wilbe-developer/wilber-agent-access. Add the marketplace, install `wilber-agent-access@wilbe`, and verify the publisher and version. Keep setup explanations short and non-technical. If a fresh task is required, stop and tell me only: "Wilber Agent Access is installed. Please open a new task and send: Continue Wilber setup." In the fresh task, open secure Wilbe sign-in, verify the connection with `wilber doctor`, and recommend one useful first task. In Claude, also help me enable auto-update in Plugins > Marketplaces > Wilbe. Never ask me to paste credentials or tokens into chat.

## Windows and updating Claude Code

Version 0.11.1 and later start the Claude connector directly with Node.js, avoiding the Unix shell launcher that could fail on Windows. Node.js 22 or later must be available to Claude. If you just installed Node.js, restart Claude so it picks up the updated PATH.

To update an existing installation, ask your Claude agent to run:

```text
claude plugin update wilber-agent-access@wilbe
```

Then follow Claude's plugin reload instruction or open a new task. Ask it to verify your identity, available tools and connection with `wilber doctor`. The update uses your existing approved connection; another sign-in is needed only if it has expired or been revoked.

If invoking the helper manually on Windows, use `node "<plugin-path>/bin/wilber.mjs" doctor` instead of the Unix `bin/wilber` script. The connector and helper use the same local credential store.

## Codex CLI

```bash
codex plugin marketplace add wilbe-developer/wilber-agent-access
codex plugin add wilber-agent-access@wilbe
```

After installation, open a fresh task when Codex requires one. In that task, resolve the plugin's source path and run its bundled command for your role: `bin/wilber auth login --audience founder` for a portfolio founder, `bin/wilber auth login --audience captain` for a Captain, or `bin/wilber auth login` for a team member. Codex opens Wilbe in the browser. Sign in with your own Wilbe account and approve the connection, then run `bin/wilber doctor`.

## Verify Wilber

Start a new task and ask:

```text
Show my Wilber identity, permissions and available tools. Help me choose one useful first task within that access.
```

The plugin shares one browser-approved credential between its MCP tools and CLI. It is stored privately on the device and is never copied into chat.

Portfolio founders run `wilber auth login --audience founder`; Captains run `wilber auth login --audience captain`. Sign in with your own Wilbe account, review the permission checklist and approve. The latest plugin renews the connection automatically while you use it. Its access remains limited by both your selected permissions and your current Wilbe access. After 90 days without renewal, sign in again. Existing eligible connections upgrade in place when the updated plugin is next used, without adding permissions. Older installed plugins need an update to enable renewal. Revoke it at any time in Profile Settings > AI access. Reviewed submissions enter Wilbe's review queue before any CRM merge or outreach.

The bundled `wilber` CLI remains available for complete workflow exports and local workflow editing. It uses the same authorization as the plugin connection:

```bash
wilber auth login
wilber doctor
```

The team login above opens Wilbe in the browser and stores the resulting OAuth grant in the operating system credential store. The local MCP proxy reads the same grant. It does not ask for a token. `wilber auth login --manual` remains available only as an explicit compatibility fallback for clients that cannot complete browser authorization.

## Versioning and provenance

The current CLI and Claude plugin version is `0.12.0`. The Codex plugin reports `0.12.0+codex.20261119`; the suffix identifies its Codex build of the same release. Both marketplace catalogs install the plugin from `plugins/wilber-agent-access`.

GitHub shows the last commit message beside each folder. An older release number beside `.agents/plugins` or `.claude-plugin` records when that catalog last changed. Check the plugin manifests and [release notes](https://github.com/wilbe-developer/wilber-agent-access/releases/latest) for the current version.

Wilbe publishes versioned Git history and release tags in this repository. The authenticated ZIP available in Wilbe Profile Settings is a fallback build of the same source and includes `RELEASE.json` with the originating platform commit.

### Captain networking and sourcing

Wilbe already runs central online prospecting. Captains add local knowledge and relationships. Ask your agent to help with permitted platform work, such as:

> Turn my notes from yesterday's lab visit into proposed private CRM contacts, updates and follow-ups. Show me what you would save before making changes.

Public research can help find local inroads too:

> Help me find potential founder teams in quantum technology around Paris. Group people from the same team, show the evidence and uncertainty, and check the prospecting and relationship context available to me before suggesting who to approach. Let me choose which contacts to save.

The agent should surface known holds, previous outreach and coordination needs. Limited or unavailable searches leave Wilbe context unknown. A private CRM save, sharing a reviewed copy with Wilbe and contacting someone are separate actions.

### Platform tools

With explicit connection approval, founders and Captains can use their permitted platform work through MCP. Own and shared Build work, profiles and settings, learning, private community resources, notifications, offers and Captain operational tools keep their current role and resource checks. Every new permission requires fresh browser approval. Existing connections keep their approved access.

Private messages can be read, drafted and sent on the member's instruction. Ongoing private participation requires a named audience, purpose, send limit and expiry, and is off by default. Forum publishing follows the member's instruction. Reading does not mark a message seen. Adding people or sharing earlier history requires a separate explicit choice.

Use `wilber files upload` with the listed preparation tool and reviewed target arguments to transfer local files privately. The server checks actual bytes before attachment. A verified upload may still need its separately authorised message send. Keep the original file and request ID after interruption. Current platform limits and any existing intentional public sharing apply. The older `wilber build upload` remains a self-only compatibility command with its original 4 MiB limit.

Use `wilber account export --output <private-local.json>` to save your own export with private file permissions. Passwords, verification codes and file bytes stay out of chat. Provider sign-in, email verification, device permissions and external event registration retain their normal ceremonies.

Wiki resources include source links and opaque attachment references. Entitled private PDFs and permitted files use short-lived read links. Arbitrary storage paths are not accepted. Never publish or persist a temporary link; cite its source page and file label.
