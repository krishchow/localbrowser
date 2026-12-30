# Review before approving

A small terminal screen for a privileged step: read it like `less`, approve or decline, watch it run, then read the outcome. It exists so that typing a sudo password is never the first time you see what the password is for.

```sh
python3 tools/review/review.py tools/review/examples/demo-ok.json     # harmless, to try the keys
python3 tools/review/review.py PROPOSAL --print                        # plain text, nothing can run
python3 -B -m unittest discover -s tools/review
```

Python 3.9+ and OpenSSH, no other dependencies.

## What the screen shows

| Section | Written by | Contents |
|---|---|---|
| What this does, changes, leaves alone | The agent proposing the step | Plain-language claims. |
| Success looks like, How it can fail, Undo | The agent proposing the step | What to expect, each known failure and the state it leaves. |
| Second opinion | A model, once connected | A stub today, see [where a model fits](#where-a-model-fits). |
| Host state now | The host | Output of the proposal's read-only `preview` command, run without sudo. |
| Exactly what runs | This tool | The full text handed to `sh`. Nothing else is sent. |
| Source | The files | Every file the step uses, with line numbers. |

Keys: `j`/`k` or arrows scroll, space and `b` page, `g`/`G` jump to the ends, tab and shift-tab move between sections, `/` searches and `n` repeats it. `a` then `y` approves and runs. `q` then `y` declines, so a `less` habit cannot decline by accident.

## What you read is what runs

Each source file is hashed when the review opens. The script starts by checking the host's copies against those hashes and stops with "Nothing ran" if one differs. The review also shows, before you approve, whether each host copy is identical. `sudo -v` comes after that check, and `sudo -k` drops the credentials when the step ends.

## Outcomes

| Screen | Meaning | Exit code |
|---|---|---|
| SUCCESS | The step exited 0. | 0 |
| FAILED | The step ran and exited non-zero. Its output and the known failures are shown. | 1 |
| NOT RUN | The directory was missing, a host file differed, or sudo was not granted. | 1 |
| UNKNOWN | The connection dropped or the step was interrupted. Check the host; do not rerun blindly. | 1 |
| DECLINED | You pressed `q`, then `y`. Nothing ran. | 2 |

`review.script(proposal, as_root=True)` gives the same script without the `sudo -v` and `sudo -k` lines, for a runner that is root already and takes the approval some other way.

Without a terminal the review is printed and nothing can be approved (exit 3). The outcome and the captured output are saved, readable only by you, in `~/.local/state/localbrowser/reviews/ID.json`, or where `--result` says.

## Writing a proposal

A proposal is a JSON file. See [the two examples](examples) for the shape.

- `id`, `title`, `host` (`user@address` or `local`), `dir`, `sudo`, `run`: where and what. `run` is shell text, shown unchanged.
- `what`, `changes`, `keeps`, `success`, `failure`, `undo`: the claims. All are required, so a step cannot be proposed without saying how it fails and how to undo it.
- `preview`: an optional read-only command, run without sudo before the screen opens.
- `sources`: files to show. `path` is relative to the repository. `remote` names the host's copy, relative to `dir`, and makes the hash check apply. `focus` is the start of a line to offer as a tab stop.

The claims are only as good as their author. The script, the sources and the host state are there to check them against.

## Where a model fits

[explain.py](explain.py) has two extension points. Both are stubs that return nothing and make no network calls.

| Hook | When | What it is for |
|---|---|---|
| `second_opinion` | Before approval | An independent reading of the script and sources: do they do what the claims say? Best done by a different, stronger model than the agent that wrote the proposal. |
| `digest` | After the run | A few lines on what the output shows against the expected results. Output can hold host details, so a local model fits here. |

Whatever they return is shown under its own heading as machine-written. Neither can approve or decline a step, and the verdict on the outcome screen always comes from the exit code.
