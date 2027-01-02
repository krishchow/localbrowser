# Security

localbrowser lets a program act in a browser you are signed in to. Read this before you use it.

## What it is for

One person, on their own machine, letting their own assistants read and act on web pages, with
that person deciding what is allowed. It is not a service for other people, and it is not a way
to make automated traffic look human.

## What it will not do

- **No evasion.** No stealth, fingerprint changes, proxy rotation or challenge solving. A site
  that refuses automated agents stays refused, and the tools say so.
- **No decisions by the agent.** An approval or a sign-off is answered by a person, in the
  browser or in the client they are sitting at. If you switch on `reviewer.auto_steps`, your reviewer
  command can answer for you at the `auto` steps of a saved runbook that you approved, or that comes from a repository you listed in
  `trusted_playbook_repos`. It is off by default.

## What protects you

- **Loopback only.** The gateway publishes on `127.0.0.1`. The extension's socket must never be
  exposed; the MCP port may be put behind `tailscale serve`.
- **Two tokens.** The caller token can open sessions and start tasks. The agent token can only
  use browser tools on the session a task gave it.
- **The extension pairs with the gateway** by a shared secret, checked in both directions, and
  the gateway accepts only that extension's origin.
- **Policy before every call**, and again when an action lands on another site: allow, ask,
  ask every time, sign-off, or deny.
- **Sign-off on actions that commit**, enforced by the gateway from what it reads on the page,
  not left to the agent to ask for.
- **The gateway's own record of the change** in each sign-off, so you do not depend on the client's
  account of it.
- **Script tools are off.** `browser_evaluate` and `browser_run_code_unsafe` are not listed
  unless you turn them on, and the default policy denies them.
- **Stop.** One button detaches every session.
- **Audit log** of every call and decision, with typed text left out.

## What does not protect you

- **A caller is trusted to show you its forms.** With `prompt_in_client` on (the default), a
  caller that can show MCP forms gets each prompt: alone when the question is whether it may use a
  site, and beside Chrome for an action on a page. A client configured to answer forms by itself, or anything else holding the caller token, can then approve its own
  actions. Set `prompt_in_client: false` to keep every decision in Chrome.
- **Anything with the caller token can use your signed-in browser** within the policy. Treat it
  like a password.
- **A page can lie to the sign-off.** The form's destination and values are read by script in
  the page's own world. The picture in the prompt is not.
- **The sign-off has gaps**, listed under Known limits in the README. It lowers the chance of an
  unreviewed commit; it does not remove it.
- **Page content reaches the client**, including the value of a filled password field in a
  snapshot. Do not let an agent you do not trust read pages you would not show it.
- **Whoever can write `policy.yaml` decides the policy**, and an edit counts at once. The container
  cannot write it, but an assistant with a shell on your machine can.
- **The second opinion can be wrong or misled.** It reads text from the page, which may be written to
  steer it. When it is on, the page's address, and the changed and submitted field values, go to the
  model server you named; passwords, card numbers and one-time codes, as far as they can be
  recognized, do not. It is off unless you set it up.
- **A reviewer can be wrong or misled too**, and it is sent the same kind of data: the page's address, what
  the client said, and typed and changed values, except passwords, card numbers and one-time codes as far as
  they can be recognized. Where that goes depends on the command you set. With `on_no: stop` its no keeps an
  action from you. Its yes approves nothing, except at an `auto` step of a runbook once you switch on
  `auto_steps`: then a wrong yes runs the action. It is off unless you set it up.
- **The check of a runbook step has blind spots.** The reviewer is never sent the value of a hidden field,
  only names. The gateway compares the values with what the page shows and asks you when they differ, but it misses a
  field that nothing on the page relates to, and a button that is in no form. The reviewer does not see changes in plain text either. Mark a step `ask` where that matters. For an `auto` step the
  reviewer also gets the visible text around the button and a picture of it, whether `auto_steps` is on or not.
- **In an `auto` step, a click that your policy does not hold runs unchecked**, and approving a runbook lets
  the session use the sites it names. Whoever can push to your runbook repository can change the steps, so
  read them each time. Repositories in `trusted_playbook_repos` are the exception you make yourself: a published runbook
  from one runs without showing you the plan, so list only those where you accept every push. `ask` steps still ask.
- **Pictures of the pages an agent works on are held in the gateway's memory** until the session ends
  or the change is signed off. They are not written to disk. `step_pictures: false` turns off those
  taken after each action.
- **Prompt injection.** A page can contain text written to steer the agent. The policy and the
  sign-off limit what a steered agent can do; they do not stop it from being steered.
- **The debugger permission.** The extension holds Chrome's `debugger` permission, as the
  upstream Playwright Extension does. Chrome shows its debugging bar while a session is attached.

## Reporting a problem

Please report a vulnerability privately through GitHub's "Report a vulnerability" on this
repository's Security tab, not in a public issue.
