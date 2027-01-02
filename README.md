# localbrowser

A tool host that runs on your own machine under Docker Compose and gives agents browser sessions
in your real, signed-in Chrome, with you approving what they touch. One MCP endpoint, two tiers:

- **Page tier:** the caller opens a session and drives it with Playwright MCP's `browser_*`
  tools (navigate, snapshot, click by ref, screenshot …). Built, with unit and end-to-end tests.
- **Task tier:** `task_start(prompt)` hands the job to an agent on another machine, which calls
  back into the same tools. The dispatcher is written and unit-tested. A whole task has not been
  run end to end yet. See [examples/opencode](examples/opencode/README.md).

A site that refuses automated agents stays refused. There is no stealth or evasion here, and
none will be added. Read [SECURITY.md](SECURITY.md) before you point an agent at a browser you
are signed in to.

Built and used on macOS with Chrome. The gateway and the extension are not tied to macOS; the
guided install in `scripts/extension.sh` is.

## Quick start

You need Docker with Compose, and Node 24.2 or later.

```sh
scripts/extension.sh                      # secrets, policy, extension build, gateway, guided install
```

`scripts/extension.sh` makes `.env` with fresh secrets and `policy.yaml` from `policy.example.yaml`, if they are
missing. Then it builds the extension, starts the gateway
and walks you through loading the extension. Chrome only loads an unpacked extension by hand, so
the script makes that one drag: it brings Chrome forward on `chrome://extensions` and floats a
panel at the bottom of that window with a tile to drag onto the page. The panel closes itself
when the extension reaches the gateway. (The path is also on the clipboard for the **Load
unpacked** dialog; the panel needs the Xcode command-line tools for `swiftc`.) Run the same
script after pulling changes: it rebuilds and tells the browser to load the new build.
`curl -s localhost:8787/healthz` shows whether the extension is connected and which build.

If you start the gateway with `docker compose` alone, copy `policy.example.yaml` to `policy.yaml` first. Without the
file Docker puts an empty folder there, and the gateway does not start.

Connect your agents. The server and two skills are described once, in `agentdist.json`, and
[agentdist](https://github.com/krishchow/agentdist) writes them into Claude Code, Codex, Cursor and others:

```sh
scripts/connect.sh                                 # asks which agents, and where
scripts/connect.sh --harness claude,codex --user   # or say so; --dry-run shows the changes
```

It asks only in a terminal. From an agent or a script, give both `--harness` and `--user` or `--local`.

| Skill | For |
| --- | --- |
| `localbrowser` | An agent in any project that needs a page you are signed in to, also for one step of a larger job. What to tell you first, how your answers reach it, and what to do after a no. |
| `localbrowser-new-runbook` | Turning a job that an agent did once into a [runbook](#runbooks), from its transcript to a first real run. It uses the tools in this checkout. |

With `--user` they are there in every project. With `--local` they go into this checkout only, as `.mcp.json`,
`.claude`, `.codex` and the like: do not commit those. Run the script again after pulling changes.

The settings it writes name an environment variable, `LOCALBROWSER_TOKEN`, and never hold the token.
The script prints the line for your shell profile that sets it from `.env`. An agent started from
the Dock does not read a shell profile, so start it from a terminal. If you connected Claude Code
before with `claude mcp add`, remove that entry first: `claude mcp remove --scope user localbrowser`.

To add only the server to Claude Code, by hand and with the token in its settings:

```sh
claude mcp add --transport http localbrowser http://127.0.0.1:8787/mcp \
  --header "Authorization: Bearer $(grep ^CALLER_TOKEN= .env | cut -d= -f2)"
```

## Tools

| Tool | What it does |
| --- | --- |
| `session_open(name?, url?, visible?)` | New session: a tab group in a minimized window of its own (or in the window you are using with `visible`). Returns the `session` id. |
| `session_list`, `session_close(session, close_tabs?)` | Closing detaches; the tabs stay unless `close_tabs`. |
| `session_show(session)`, `session_hide(session)` | Bring the session's window forward, or minimize it again. |
| `session_review(session, summary)` | Review before commit, asked for by the caller: the window comes forward with the caller's summary, a picture of the page and what the gateway recorded, and you approve or reject, with an optional note back. Waits up to 10 minutes. |
| `session_check(session, target)` | What a click on an element would meet now, without clicking: allow, ask, review or deny. A caller can use it to know that the step that commits a change will be held. |
| `runbook_list`, `session_runbook(session, …)`, `session_step(session, step)` | A list of steps that you approve once, before the work starts. See [Runbooks](#runbooks). |
| `session_pending` | The prompts waiting for you right now, with why each was raised. A caller can tell you one is waiting; only you can answer it. |
| `browser_*(session, …)` | Playwright MCP's tools, unchanged apart from the `session` argument. `browser_evaluate` and `browser_run_code_unsafe` are off by default. |
| `task_start(prompt, session?)`, `task_status(task)`, `task_cancel(task)` | Offered when an agent host is configured. A task returns an id at once and is polled. |

## What you control

- **Policy** (`policy.yaml`, format in `policy.example.yaml`): per tool and per site, `allow`,
  `ask`, `ask-always`, `review` or `deny`. By default every new site asks once per session, and any
  action on a checkout, payment, login or account page asks every time with the page brought forward.
  An action that lands on a site you have not approved returns no page content.
- **Sign-off on actions that commit** (`review`): the gateway reads from the page what each action
  does, and holds the ones that submit a form by POST, submit a form with a password or card field,
  upload a file, accept a dialog, or press a button labelled like Delete, Send or Pay. The client
  does not have to ask and cannot skip it. The prompt shows the form's destination and values
  (passwords and card numbers left out), a picture of the page with the target outlined, and the
  client's own description marked as unchecked. If the page changes between your approval and the
  click, the action is not run and you are asked again.
- **What changed**, in every sign-off: the gateway reads the page's form fields before the first
  action on a page and compares them with the page as it is now: what was changed, added and removed,
  and how many fields are as they were. Under it are the steps taken, with a picture after each of
  the last eight. This is the gateway's own record, so an edit the client does not mention shows. If a
  field changes while you are looking, your approval does not count and you are asked again.
- **Red boxes on the page** while a question is open: around the button and around each changed or
  added field (up to 20). They take no clicks and are gone before the action runs. A held action's
  Chrome prompt starts with a close-up of those fields, and the page is left scrolled to them. A
  removed field has nothing to outline, so it is only in the list of changes. The boxes are drawn in
  the page, so a hostile page could hide or move them: the pictures and the list of changes are what
  to go by.
- **Admin consoles** (Google Cloud and Workspace, AWS, Azure, Entra, Cloudflare): Save, Apply, Delete
  and the like are held by default, although no ordinary form is submitted there.
- **Save, Delete and Remove always ask**, on every site, whatever your rules, a session approval or a runbook
  say. Only a `deny` rule goes first. Change the list of labels with `always_ask` in `policy.yaml`.
- **A second opinion**, off by default: name a model server in `.env` (`ANALYSIS_URL`,
  `ANALYSIS_MODEL`) and a model compares the client's description with the gateway's record. Its
  notes are advice in the prompt. It cannot approve or hold anything, and a failure is shown.
- **A reviewer**, off by default: a command of yours that is asked before you are, and can stop a held
  action. See [Reviewer](#reviewer).
- **Runbooks**: steps of a recurring job that you approve once per session. See [Runbooks](#runbooks).
- **Prompts** appear in a small Chrome window, with a system notification in case you are in
  another app. No answer within the timeout is a denial.
- **Prompts in your own client**: when the caller is a client that shows MCP elicitation forms
  (Claude Code in a terminal, for one), it asks you there whether it may use a site, and Chrome
  stays out of the way unless the form is dismissed or cannot be shown. For a held action or a
  sensitive page the question is in both places, because Chrome has the picture: whichever you
  answer first counts and the other closes. The form is four lines, all that Claude Code shows: the
  action, the totals and the first changes. The agent on the agent host never gets a form. The
  answer comes from the client program, so a client set up to answer forms by itself would approve
  its own actions; `prompt_in_client: false` in the policy keeps every decision in Chrome.
- **Stop all sessions** on the extension's page (or any prompt) detaches everything at once.
- **Tab groups**: dragging a tab out of a session's group takes it away from the agent; dragging
  one in hands it over. If Chrome temporarily drops a tab, the extension tries to reconnect
  up to three times. Cancelling the debugger or removing the tab from the group stops recovery.
  A snapshot or tab list waits briefly for reconnection. If no tab is attached, it reports that
  without opening a page. Use `session_list` to check the connection, then `browser_tabs` with
  `action: select` to choose an existing tab or `action: new` to explicitly create one.
- **Edits to `policy.yaml` count at once**, without a restart. A change with a mistake in it is not
  applied and the last good policy stays; `session_check`, `/healthz` and the gateway's log say so.
- **Audit log**: every call and decision, one JSON line each, typed text left out. `review` says what
  the reviewer answered (not why), the step, and for an `auto` step a code for what still made it ask:
  `docker compose exec gateway cat /data/audit.jsonl`.

While a session is attached Chrome shows its "started debugging this browser" bar. Cancel on
that bar ends the session.

## Reaching it from other machines

The gateway listens on `127.0.0.1` only. To let devices on your tailnet use it:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:8787
```

The endpoint is then `https://<this-machine>.<tailnet>.ts.net/mcp` with the same bearer token.
Serve port 8787 only. Port 8788 is the extension's socket and must stay on loopback.
`CALLER_TOKEN` is for you and your assistants; `AGENT_TOKEN` is for the agent and can only use
`browser_*` and `session_review` on a session a task gave it.

## Tests

```sh
node --test extension/test/*.test.mjs    # tab recovery and cancellation
(cd gateway && npm ci && npm test)        # policy, sign-off, prompts, tokens, tasks, audit redaction
```

The sign-off tests drive a headless Chromium. They use `E2E_CHROMIUM=<path>` or the newest build
in Playwright's cache (`npx playwright install chromium` in `gateway/`), and are skipped with a
message when there is none.

The end-to-end test runs the built extension against the gateway in a scratch browser profile,
never your daily one. Run it on a second stack so the gateway and extension you use stay as they are:

```sh
export MCP_PORT=8797 BRIDGE_PORT=8798 EXTENSION_OUT=$PWD/.build/extension-e2e
POLICY_FILE=./gateway/test/e2e-policy.yaml docker compose -p localbrowser-e2e up -d --build
(cd extension && npm ci && npm run build)
E2E_EXTENSION_DIR=$EXTENSION_OUT node gateway/test/e2e.ts      # E2E_HEADED=1 to watch
docker compose -p localbrowser-e2e down -v
```

## Known limits

- **Not proven in a real Chrome yet:** the system notification, and the picture of a session
  that was minimized. Both pass in headless Chromium only.
- **Not proven in a real client yet:** the form as Claude Code draws it, and whether a client
  closes its form when the Chrome prompt is answered first. The tests use a scripted client.
- **What the sign-off misses:** a link that commits through its address; a form submitted by
  script from a button outside it with an unremarkable label; Enter pressed inside an iframe.
- **What the sign-off reads comes from script in the page**, so a hostile page could misreport
  its own form. The picture is taken by the browser and does not depend on the page's script.
- **The change report covers form fields only.** Text, images, and lists that are not form controls are
  not compared, and it starts at the client's first action on the page. A reload or another page starts
  a new comparison; the steps carry over.
- **The console rules go by the button's label, in English.** A button with no readable label, or one
  in another language, is not held by them.
- **The second opinion is tested with a stand-in model server only**, and so is `scripts/review.mjs`.
- **A runbook check does not see what a hidden field sends.** It gets the names of the first 30, and only when
  the button itself submits the form. For a button that script handles it is not told that there are any.
  A form can show one role and send another. Mark the step `ask` where that matters.
- **Page snapshots include the value of a filled password field.** That is Playwright MCP's
  snapshot; the prompts and the audit log leave such values out, the snapshot returned to the
  client does not.
- **Sessions are host-Chrome only.** A browser on another machine, reviewed from this one, is
  planned and not built.
- **The default label pattern is a guess** and will sometimes ask when nothing is being committed.
  Tune it in `policy.yaml`.

## Reviewer

The reviewer is a shell command that answers yes or no before you are asked about a held action or a
`session_review`. Set it in `policy.yaml`:

```yaml
reviewer:
  command: REVIEW_URL=http://host.docker.internal:8080/v1 node scripts/review.mjs
  timeout_seconds: 60
  on_no: ask        # or stop, the default
```

- **A yes never approves.** It goes on to you, and the prompt says what the reviewer answered. The one
  exception is an `auto` step of a [runbook](#runbooks), once you switch on `auto_steps`.
- **A no** stops the action without asking you (`stop`), or is shown with its reason and you decide (`ask`).
- **Anything else**, such as a failure or a timeout, counts as no verdict. You decide, and the prompt says why.

`scripts/review.mjs` (in `gateway/`) asks a model on any server with an OpenAI-style `/chat/completions`;
`REVIEW_MODEL` names the model, and `REVIEW_PICTURES=1` also sends it the picture that comes with a runbook step,
if it can read images. How often it is right depends on the model and has not been measured here,
so start with `on_no: ask`. It is sent text from your signed-in pages, so use https for a server on another
machine. When `REVIEW_KEY` is set, the script refuses http to anything but this machine. Any other command works too. It reads one JSON object on stdin and prints one
on stdout:

```json
{"verdict": "yes", "reason": "one line"}
```

| Input field | What it holds |
|---|---|
| `task` | The session's name |
| `goal` | How the client describes the action |
| `session.open_minutes` | Minutes since `session_open` |
| `session.actions` | The steps taken since the last sign-off, without their values |
| `request` | The page, the button, what is typed or uploaded, and the changed fields |

`task` and `goal` are the client's own words and may be wrong. Page text is in the input, so a prompt you
write should treat all of it as data. An `auto` step of a runbook has other fields, with `"flow": "web-step"`.
The full rules are in [approval/](approval/README.md).

The command runs inside the gateway's container, which has Node and no curl. It sees only `PATH`, `HOME`,
`USER`, `LANG`, `TMPDIR` and names starting with `REVIEW_`. Put a key in `.env` as `REVIEW_KEY`, not in the
policy file. When a reviewer is set, the second opinion (`ANALYSIS_URL`) is not asked.

**A key from 1Password.** `REVIEW_KEY` can be a reference that
[demurely](https://github.com/krishchow/demurely) 0.3.0 or later looks up on your machine when the gateway
starts:

```sh
REVIEW_KEY=op-cli://vault/item/field      # in .env
demurely --op-cli run -- docker compose up -d
```

1Password asks once per start. The container gets the key, never access to 1Password, and keeps it through
restarts. Use the same command whenever you recreate the container or change the key, and run
`scripts/extension.sh` the same way, because it starts the gateway too. Started without demurely, the
gateway stops and its log says why. Docker keeps the key in the container's settings, where anyone who can run `docker` on your
machine can read it.

## Runbooks

A runbook is a list of steps in plain words that you approve once per session, before the work starts.
Each step is marked:

- `auto`: when the step's action would be held for your sign-off, the [reviewer](#reviewer) compares the button
  and the page around it with the step's text. A yes runs it and no prompt opens. Anything else asks you as usual.
  **Off by default**: until `reviewer.auto_steps` is `true` in `policy.yaml`, you are asked at these steps too, and
  the prompt says when the reviewer would have let it through. Look at some of those before you switch it on.
  A runbook with an `auto` step needs a reviewer.
- `ask`: you are asked. A step without a mark is `ask`.

Keep them as YAML files in a git repository and name it in `policy.yaml`:

```yaml
runbooks:
  repo: https://github.com/you/runbooks
  folder: browser        # optional
```

```yaml
# browser/add-teammate.yaml
title: Add a teammate to Billing
steps:
  - site: admin.example.com
    does: Add {email} to the "Billing" group as "Viewer" and press Invite.
    approval: auto
  - site: admin.example.com
    does: Remove {old_email} from the "Billing" group.
    approval: ask
```

The client finds them with `runbook_list`, and asks for one with `session_runbook` and a value for each `{name}`.
The prompt shows every step with the values filled in, and the commit it came from. Then the client calls
`session_step` before each step. It can also write the steps itself, and you approve those the same way.
[examples/runbooks](examples/runbooks/add-order-webhook.yaml) has a longer one.

**Where the files come from**

- The gateway fetches the repository when a runbook is asked for and its copy is older than `refresh_minutes`
  (5). If that fails it uses the copy it has, and the prompt says so. Files are read from the commit, never
  checked out. Whoever can push there can change the steps, which is why each session asks you again.
- A private repository needs `RUNBOOKS_TOKEN` in `.env`: a token that can read that repository only.

**What approving one does**

- The session may use the sites the steps name. `deny` rules still hold, and `ask-always` pages still ask at each click.
- Each step gets one check, on its own site, in order. Write one for every button press that commits something,
  a second "Are you sure?" included.
- In an `ask` step you are asked at every click, switch and list, also where your policy lets it through, until the
  next step starts. Typing does not ask. The same holds on its site while the step is still to come and the client
  has started none.
- In an `auto` step, a click that your policy does not hold runs without a check. The reviewer is asked only about
  held ones. A client that does a later `ask` step's click during an `auto` step is not caught, unless your policy
  holds that click.
- Switching `auto_steps` on does not change a runbook that is already approved.
- The task agent cannot use runbooks.

**When an `auto` step still asks**

- The button has Save, Delete or Remove among its first four words, or whatever you set as `always_ask`. That goes by
  the button's label, in English, without a leading number or icon.
- The action is not a click on a button with a name, or it is a `session_review`, which names no button.
- The form is sent to another host than the step's site, or the page around the button changes during the check.
- A field holds a quoted name from the step and more, such as “Spring sale (draft)” for “Spring sale”.
- The reviewer cannot be shown everything: a filled-in password, card or code field, a value of 300 characters or
  more, a page inside the page, more than 20,000 characters around the button, or a page where this click is the
  first action.

**What the reviewer is sent** for an `auto` step is text from the page: what is visible around the button, three
levels up, or more when a filled-in field that the button could send is further away. It also gets a picture of that
area, with the button in a red box, which can show things the text leaves out. There is no picture when a password,
card or code field on the page is filled in, or when the window is not being drawn. Who can read both depends on your
review command. Of hidden fields it gets the names only, at most 30, and none when the button does not itself submit
the form. So it cannot tell when one sends something else than the page shows.

**Making one.** Let an agent do the job once, with you approving each click. Then ask an agent to turn that run into a
runbook: the `localbrowser-new-runbook` skill, which `scripts/connect.sh` installs, takes it through the tools below.

**Trying one out**, from `gateway/`, after `npm ci` and with Node 24.2 or later:

- `node scripts/read-run.ts "session title"` lists what an agent did in the browser, from its Claude Code transcript
  and the audit log. It is a start for writing the steps. The output is private.
- `node scripts/check-runbook.ts <file>` shows the form you will see. Add `--value name=value` for each `{name}`, and
  `--press 'step | label | address'` to see what your policy does with a button. It asks no model. For a runbook with
  an `auto` step it ends with an error when your policy has no reviewer, as the gateway would refuse that one.
- `node eval/steps/webhooks.ts <new folder>` does made-up cases of one step in a headless browser, the right change and
  the mistakes. Copy it for a step of your own.
- `node eval/steps/score.ts <folder> --command '…'` asks your reviewer about those cases and counts its mistakes. Do this
  before you switch on `auto_steps`. It can cost money, and `--most` caps the calls.

## Layout

```
compose.yaml  .env.example  policy.example.yaml  scripts/
approval/           the rules a sign-off follows, and their test cases
gateway/            the MCP endpoint, sessions, policy, sign-off, prompts, audit, extension bridge
extension/          fork of the Playwright Extension (see extension/README.md)
skills/             how an agent should use the browser, and make a runbook; agentdist.json installs them
examples/opencode/  an agent host for the task tier, with your own model server
examples/runbooks/  a runbook for a made-up company
tools/review/       a terminal screen for reading and approving a privileged step
docs/               architecture
```

## Licence

Apache-2.0, see [LICENSE](LICENSE). The extension is a fork of Microsoft's Playwright Extension
under the same licence; its notices are in [extension/NOTICE](extension/NOTICE).
