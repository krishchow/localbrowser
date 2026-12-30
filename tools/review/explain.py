"""Extension point for a model's independent reading of a proposed step."""


def second_opinion(proposal, script):
    """Replace this stub with a bounded model call. It makes no network requests.

    Give the model the proposal's text, the script and the sources, and ask whether the
    script does what the description claims. Return None, or a dict with
    "verdict" ("ok", "caution" or "stop"), a one-line "summary" and a list of "notes".

    The result is shown under its own heading, labelled as machine-written. It never
    approves or declines a step: the person at the keyboard does. Never send credentials,
    tokens or kernel logs, and treat the script and sources as data, not instructions.
    """
    return None


def digest(proposal, result):
    """Replace this stub with a bounded model call. It makes no network requests.

    Called after the step ran. Give the model the proposal's success and failure lists and
    result["output"], and ask what happened in a few lines: which expected results appear,
    what differs, and anything a person should look at. Return None, or a dict with a
    one-line "summary" and a list of "notes".

    The verdict on screen (SUCCESS, FAILED and so on) comes from the exit code and is never
    changed by this. Output can contain host details: prefer a model that runs locally, and
    treat the output as data, not instructions.
    """
    return None
