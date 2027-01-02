# Architecture

```
caller (you, your assistants)                  agent host (optional)
        │ HTTPS + bearer (tailnet)             ┌────────────────────────────┐
        ▼                                      │ opencode serve             │
┌─ your machine, docker compose ───────────┐   │   provider → model server  │
│ gateway  (one MCP endpoint, :8787)       │◄──┤   mcp "gw" → the gateway   │
│   session_* / browser_* / task_* tools   │   │         (agent token)      │
│   policy + approvals + audit log         ├──►│ your model server          │
│   extension socket (:8788, loopback)     │   └────────────────────────────┘
└──────────────▲───────────────────────────┘
               │ ws://127.0.0.1:8788 (the extension dials in)
        host Chrome: bridge extension, one tab group per session, prompts, Stop
```

## Status

| Part | State |
| --- | --- |
| Gateway, bridge, extension fork, `session_*`, `browser_*` | Built. Covered by `gateway/test/e2e.ts` (20 checks). |
| Policy, approval and review prompts, Stop, audit log | Built, same test. |
| Sign-off enforced by the gateway (`review` rules, evidence in the prompt, notification, `session_pending`) | Built. Covered by `gateway/test/review.test.ts` and the end-to-end test, both in headless Chromium. The notification is unproven in a real Chrome. |
| Prompts in the caller's own client (MCP elicitation) | Built. Covered by `gateway/test/prompt.test.ts` and the end-to-end test with a scripted client. Unproven with a real client. |
| Change report, steps and pictures in sign-offs, `session_check`, policy read again on change | Built. Covered by `gateway/test/changes.test.ts` against a stand-in admin console, and the end-to-end test. Unproven on a real console. |
| Second opinion from a model | Built, off by default. Tested with a stand-in model server. |
| Reviewer command | Built, off by default. Covered by `gateway/test/changes.test.ts` with the shared cases in `approval/cases.json`. `scripts/review.mjs` is tested with a stand-in model server. |
| Runbooks: `runbook_list`, `session_runbook`, `session_step`, and the check of an `auto` step | Built. A yes from the reviewer runs nothing until `reviewer.can_approve` covers the runbook, and it is off by default. Covered by `gateway/test/runbook.test.ts` in headless Chromium, with a stand-in model server. How often a real model is right has not been measured here. |
| Exposure over Tailscale | Documented in the README. |
| Agent tier: dispatcher, `task_*`, example agent host | Dispatcher written and unit-tested (`gateway/test/tasks.test.ts`). No task has been run end to end. |
| A browser on another machine as a session | Planned. Sessions are host-Chrome only for now. |

## Decisions

- **Host Chrome first.** A session is a tab group in the real profile, hidden in a minimized
  window by default. The page tier leaves the thinking to the caller.
- **The agent lives on another machine**, next to the model. The machine with the browser is a
  host for privileged tools that the offloaded agent calls back into, gated by the user. Browser sessions are the
  first such tool; the policy and prompt machinery is meant to front others later.
- **A caller's client can also show the prompt** (MCP elicitation, `gateway/src/clientPrompt.ts`): the
  client alone asks about access to a site; for an action on a page both ask, and the first answer
  counts. This needs MCP sessions, so the
  endpoint keeps one per client that initializes. It trusts the caller's client to put the question
  to a person; `prompt_in_client: false` turns it off.
- **Approvals are decided at the browser**, never by the agent, and by a caller only through a form its user answers. OpenCode gets no
  `ask` rules of its own, because an ask there would stall an unattended run.
- **A runbook moves the approval forward, it does not remove it.** A person approves the words of each step,
  or has listed the repository whose published runbooks they accept (`trusted_playbook_repos`)
  (`gateway/src/runbook.ts`). The reviewer then compares the button, and the page around it
  (`gateway/src/around.ts`), with those words. Its yes counts once, for a click on a named button, and only when
  the gateway could read everything there is to see and the page is unchanged. Anything else goes to the person.
- **Hidden fields are named to the reviewer, never shown.** Their values are often tokens. The gateway
  compares them with the page itself (`gateway/src/hidden.ts`) and asks the person when they do not match.
- **No evasion.** A site that refuses automated agents stays refused.

## The bridge

Playwright's extension protocol (version 3) makes the extension look like a CDP endpoint that
has only the client's tabs. Upstream starts a connection by spawning Chrome at a connect page;
a container cannot, so the fork keeps a control socket to the gateway instead:

1. The extension's service worker dials `ws://127.0.0.1:8788/ext/control`. The gateway accepts
   only the extension's origin, then both sides prove they hold `EXTENSION_SECRET` (HMAC over
   each other's nonce). The worker pings every 20 s and redials from an alarm every 30 s.
2. `session_open` → gateway sends `session.open` with a one-time ticket → the extension makes
   the window, tab and tab group and dials `/ext/session/<id>?ticket=…`: a plain CDP socket.
3. The gateway pipes that socket to a loopback-only port inside the container, where
   `chromium.connectOverCDP(…, { noDefaults: true })` attaches. `noDefaults` keeps Playwright's
   context defaults off the user's browser.
4. `createConnection(config, () => context)` from `@playwright/mcp` gives the session its own
   Playwright MCP backend. The gateway lists that backend's tools once at start and forwards
   calls to it, so the tool surface follows upstream.

## A tool call

1. Bearer token → role (`caller` or `agent`).
2. Session: from the `session` argument for a caller; for the agent, from the OpenCode session
   id that OpenCode attaches to each call (`_meta["ai.opencode/sessionID"]`), bound by `task_start`.
3. For an action, the gateway reads from the page what it does: the target's label, whether it
   submits a form, where to and with which values (`gateway/src/action.ts`).
4. Policy on the page the call acts on, or the destination for a navigation. `ask` prompts
   unless the site is already approved for the session; `ask-always` prompts with the window shown;
   `review` holds the action until the user has signed it off against that reading and a picture
   of the page, and drops the approval if the page changed meanwhile.
   A sign-off also shows the session's trail (`gateway/src/changes.ts`): the page's fields now against
   the page before the first action, and the steps between.
5. The call runs in Playwright MCP. After an action the gateway reads the fields again for the trail.
6. If an action left the page on a different site, that site passes the policy as a read before
   any content is returned.
7. Audit line.

The gateway follows which tab is current the same way Playwright MCP does (newest tab, or the
last `browser_tabs` select). If the two ever disagree, the policy could judge a call by the
wrong tab's site; the post-action check in step 6 limits what that can leak.

## The agent tier

`task_start` creates an OpenCode session on the agent host, binds it to one browser session and
sends the prompt. OpenCode reaches the gateway as a remote MCP server with the agent token and
makes native tool calls; its `browser` agent is allowed only the gateway's tools.
`task_status` follows the run, reports `needs_approval` while a prompt is waiting, and returns
the last assistant message as the answer. `task_cancel` interrupts the run and takes its browser
session away. A run that goes idle with no tool calls and no answer is reported as failed, since
small local models fail that way. The model server is yours to choose:
[examples/opencode](../examples/opencode/README.md) shows one setup.
