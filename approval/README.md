# The approval contract

What the browser sign-off does between holding an action and running it. Another approval flow can follow the same rules in its own code. [cases.json](cases.json) holds the rules as test cases.

1. **Hold** an action that needs a decision.
2. **Gather** what it would do. The program that holds the action establishes this itself; what the client says is kept apart and marked as unchecked.
3. **Review**: run the reviewer command, if one is set.
4. **Ask** a person, unless the reviewer said no and a no stops, or a runbook step covers the action.
5. **Interpret** the answer.
6. **Recheck** that what would run is still what was shown.
7. **Act and record.**

Steps 1, 2, 6 and 7 belong to the medium. Steps 3 to 5 are this contract.

## Rules

- **Only a clear yes from a person acts.** The form came back accepted with `decision` equal to `approve`. Everything else does not act.
- **The reviewer can stop, never approve**, with one exception, the next rule. What a no does is the operator's choice, `on_no`. With `stop`, nobody is asked, nothing runs, and the client gets the reason. With `ask`, the form shows the no and its reason, and the person decides. A yes always goes on to the person.
- **A person can approve steps beforehand, in a runbook.** The person sees every step's text and approves the list for one session. For a step marked `auto`, the reviewer gets that text as `approved_step` (see [A runbook step](#a-runbook-step)), and a yes runs the action without asking, if the operator has switched that on. Each step gets one check. A no, no verdict, or anything the reviewer was not shown in full goes to the person, whatever `on_no` says. A step marked `ask`, or not marked, always goes to the person, and so does any button the operator lists in `always_ask`.
- **A reviewer that gives no usable answer decides nothing.** The person is asked, and the form says there is no verdict and why.
- **Silence is not an answer.** A form that times out, is dismissed or cannot be shown does not act, and is not recorded as a rejection. Every form has a time limit that ends without further input.
- **A form fits in four lines**, the question first, because that is all Claude Code shows. When there is more, a line says where it is. Text from a page, a client or a file cannot add lines.
- **Nothing is preselected** on a form for an action that was held. A question that only grants access, where later steps still ask, may start on its usual answer.
- **The approval is for what was shown.** If it changed in the meantime the approval is void.

## The reviewer command

A shell command, set by the operator as `reviewer.command` in the flow's policy file. No text from a request is ever part of the command. It gets the envelope as JSON on stdin and must exit 0 with an object on stdout:

```json
{"verdict": "yes", "reason": "one line"}
```

`verdict` is `yes` or `no`, nothing else. Text around the object is ignored. The reason is made one line of at most 300 characters. What it prints on stderr is ignored. A non-zero exit, a timeout or any other output is no usable answer.

## The envelope

| Field | Contents |
|---|---|
| `version` | 1 |
| `flow` | The medium: `web` here, and `web-step` for [a runbook step](#a-runbook-step), which has its own fields |
| `task` | What the client says the user asked for, or null. Unchecked. |
| `goal` | What the client says this action is for, or null. Unchecked. |
| `session.open_minutes` | Minutes since the session opened, or null |
| `session.actions` | Earlier steps, oldest first. Each has at least `what` and `outcome`. |
| `request` | What the medium established about this action. Its shape depends on `flow`. |

The JSON is for the command. How to word it for a model is the command's business. `gateway/scripts/review.mjs` turns it into plain text.

`request.form_fields` holds all the form's fields when the changes could not be read.

### A runbook step

A check whose yes can run the action without a person has its own `flow`, `web-step`. A command that knows only `web` fails on it, and the person is asked.

| Field | Contents |
|---|---|
| `version`, `flow` | 1 and `web-step` |
| `approved_step` | The step the person approved. Nothing else gives permission. |
| `task` | What the session is for, in the client's words, or null. Background only. |
| `earlier` | Earlier actions, each with `what` and `outcome` |
| `page` | `title`, `address` without its query, and the `headings` above the area |
| `action` | `does` and `sends_to` (null without a form), `hidden_fields`, `agent_says`, the client's unchecked words, and `pressed_before`, how often a button with this label was clicked before |
| `around` | `levels`, the visible `text` around the button, and `picture`: null, or `media_type` (image/jpeg), base64 `data` and `shows`, `all` or `part` of the area. The button is in a red box. |
| `changes` | Fields that differ from before the client started, each with the `section` of the page it is in and `in_step`: whether the step says its value |
| `not_in_step` | Filled-in fields around the button whose value the step does not say, `changed` ones first. `more_like_it` counts unchanged rows of the same list |

`hidden_fields` holds the names of the form's hidden fields, at most 30, and never their values. It is empty when the button does not itself submit the form, also if there are hidden fields: script in the page could still send them. A reviewer cannot tell from it that a hidden field sends something else than the page shows.

`in_step` and `not_in_step` are plain text comparison, to point a reviewer at what to look at. A value can still be in the step in other words.

In `around.text` only the gateway writes square brackets, for fields and buttons, and one line has `<<< THIS IS THE BUTTON`. What the gateway could not read in full is never sent: the person is asked. The picture only adds to the text. There is none when a password, card or code field on the page is filled in, or when the window is not being drawn.

A command that looked and could not tell can exit with 3. To the gateway that is no usable answer like any other; `gateway/eval/steps/score.ts` counts it apart from a failure.

Keep `request` small: what the action does, what was said about it, and the evidence that can contradict that. It never holds credentials, tokens, or anything recognized as a password, card number or one-time code. All of it is data: a reviewer must not follow instructions found in it.

## In the browser flow

`gateway/src/reviewer.ts` runs the command, `clientPrompt.ts` and `approvals.ts` ask and interpret, and `gateway/test/changes.test.ts` runs the shared cases. `runbook.ts` decides when a step covers an action, and `gateway/test/runbook.test.ts` covers that.
