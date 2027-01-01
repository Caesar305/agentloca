# AgentLoca

Run Claude, Codex and Gemini agents side by side on Windows, using the subscriptions you already pay for. Every agent gets its own chat, its own folder and its own brain.

## Get going

```powershell
npm install
npm run dev      # run it from source
npm run dist     # build dist\AgentLoca-Setup-<version>.exe
```

First launch shows three brains. If one says **Install** or **Sign in**, that button opens a terminal running the vendor's own installer or login. AgentLoca notices when it's done.

| Brain  | Runs on                   | CLI it drives            |
| ------ | ------------------------- | ------------------------ |
| Claude | Claude Pro, Max           | `claude` (Claude Code)   |
| Codex  | ChatGPT Plus, Pro         | `codex`                  |
| Gemini | Google AI Pro, Ultra      | `agy` (Antigravity CLI)  |

## Using it

- **Chat** is one agent, full size. **Wall** is everyone at once, with one box to message them all.
- The eyes are the status: half shut is idle, spinning is working, wide and amber means it needs you, crossed out is an error.
- **Ask first / Auto-edit / Full send** sets how much an agent can do without you. You can change it mid-turn.
- Type while an agent works. Claude and Codex read it at their next step; Gemini gets it when the turn ends.
- Hover an answer and pick **Send to…** to hand it to another agent.

### Teams

Any agent can lead up to 100 sub-agents, on any mix of brains. Tell the lead what you want ("get Codex to review this and Gemini to update the docs") and it brings them in itself, or add them by hand with **+** on the team strip.

- Each sub-agent is a full chat of its own. Open it, read it, correct it.
- Everyone on a team can message each other. When a sub-agent finishes, its answer goes to the lead, which wakes up and carries on.
- A sub-agent gets the same freedom as its lead, never more, and works in the lead's folder or below it.
- **Stop team** stops everyone. An agent you stopped stays stopped until you write to it.
- After 40 automatic turns with no word from you (5 per agent on teams bigger than 8), a team pauses and says so.
- Every agent at work is a CLI process of 200 MB and up. When memory runs short, idle agents let go of theirs and pick up where they left off when needed. Agents that still do not fit wait their turn and say "Waiting for free memory". Eight always run.

### Your screen, mouse and keyboard

Switch an agent to **Can use my computer** (next to its permissions) and it can look at your screen, click, scroll, type and press keys, in any program. What it sees shows up in its chat.

- It is off for every agent until you switch it on. A lead cannot give it to its sub-agents.
- Looking needs no further permission. Before it touches the mouse or keyboard it asks once per turn, unless it is on **Full send**.
- One agent has the mouse at a time, and a bar at the top of the screen says who. **Stop** there, or `Ctrl Alt Esc`, stops that agent and switches this off for everyone.
- Agents cannot click or type in AgentLoca itself, so they cannot answer their own requests.
- What is on your screen goes to the company behind that agent, like anything else in the chat. Close what they should not see. The last 40 pictures per agent stay on this PC until you clear the chat.
- Programs running as administrator do not accept its clicks.

| Keys           | Does                  |
| -------------- | --------------------- |
| `Ctrl N`       | New agent             |
| `Ctrl 1` … `9` | Jump to an agent      |
| `Ctrl G`       | Switch Chat and Wall  |
| `Ctrl Alt Esc` | Take the mouse back from an agent, from any program |

## How it works

AgentLoca starts each vendor's own CLI, unmodified, and talks to it over stdin and stdout. The CLI holds the login. The app never reads, stores or forwards a token, and by default it hides API keys in your environment from the CLIs so nothing gets billed per use (Settings, "Only use my subscriptions").

```
src/shared/types.ts        the contract everything builds against
src/main/hub.ts            agents, status, approvals, queue, transcript
src/main/team.ts           who can talk to whom, reports, the runaway guard
src/main/team-server.ts    the channel: a local MCP server every CLI plugs into
src/main/control/          screen, mouse and keyboard for agents
src/main/providers/        one adapter per CLI
src/preload/               window.loca, the only bridge to the renderer
src/renderer/              React UI
```

To add another brain, write one `ProviderModule` (see `src/main/providers/adapter.ts`), add its id to `ProviderId`, and give it a name and colour in `PROVIDER_META`.

Agents reach each other through a small MCP server inside the app. It listens on 127.0.0.1 only, on a random port, and every agent has its own key, which is how it knows who is speaking.

Chats live in `%APPDATA%\AgentLoca` as plain JSON on this PC.

## Updates

The installed app looks for a new version when it starts and every 4 hours, and downloads it in the background. It goes in when you close the app, or right away with **Restart to update**. It never restarts by itself, and it asks first if agents are working. Settings shows where it stands.

To ship a version:

```powershell
npm version patch            # bumps package.json, commits and tags
git push --follow-tags
```

GitHub then runs the tests, builds the installer and publishes the release (`.github/workflows/release.yml`). Apps read releases without signing in, so the repo has to stay public for updates to work.

## Limits worth knowing

- Gemini's CLI can't ask for permission when another app drives it. On **Ask first** it only reads and plans. Pick **Auto-edit** or **Full send** to let it work.
- Two agents in the same folder edit the same files. The New agent window warns you.
- Agents stop when you quit the app. Their conversations pick up where they left off next time you message them.

## Tests

```powershell
npm test             # adapters and hub against scripted CLIs, no tokens spent
npm run typecheck
npm run test:clicks  # can a real mouse reach every button
npm run test:recover # does a dead window come back with its agents
npm run test:crowd   # does the window keep up with 100 agents at work
node scripts/control.mjs C:\some\empty\folder  # computer control on a test window. Takes your mouse for 15 s
npm run build; node scripts/update.mjs C:\some\empty\folder  # a throwaway copy installs, updates itself and is removed
npm run build; node scripts/e2e.mjs C:\some\empty\folder   # the real app with your real logins
```
