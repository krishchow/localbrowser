# Agent host example: OpenCode with your own model server

`task_start` hands a browsing task to an agent that runs somewhere else and calls back into the
gateway's `browser_*` tools. This folder is one way to run that agent: [OpenCode](https://opencode.ai)
in a container, using any model server that speaks the OpenAI chat API with tool calls, such as
llama.cpp's `llama-server`.

The gateway's dispatcher and its tests are in the repository. This example has started and
answered a prompt through a local model. A whole task through the gateway and back has not been
run yet, so expect to adjust it.

## What you need

- A model server on the agent host at `http://127.0.0.1:8080/v1`, with a model that makes native
  tool calls. Change `baseURL`, the model id and its context limit in `opencode.json` to match.
- The gateway reachable from the agent host at `http://127.0.0.1:8787/mcp`. On the same machine
  that is already true. From another machine, forward the port, for example
  `ssh -N -L 8787:127.0.0.1:8787 you@machine-with-the-browser`, or put the gateway's tailnet
  address in `opencode.json`.
- Docker on the agent host.

## Run it

```sh
cd examples/opencode
umask 077
printf '%s\n' "$MODEL_SERVER_KEY" > llama-key     # an empty file if the server asks for none
{
  echo "OPENCODE_SERVER_PASSWORD=$(openssl rand -hex 32)"
  echo "GATEWAY_AGENT_TOKEN=<AGENT_TOKEN from the gateway's .env>"
} > .env
mkdir -p state work
docker compose up -d
```

Then, in the gateway's `.env`, set:

- `OPENCODE_URL` to where the gateway can reach OpenCode's API: port 4096 on the agent host,
  through a tunnel if that is another machine;
- `OPENCODE_PASSWORD` to the password above;
- `OPENCODE_MODEL` to `local/<your model id>`.

Restart the gateway. `task_start`, `task_status` and `task_cancel` appear for callers once
`OPENCODE_URL` is set.

## What the config does

- **One provider, your model server.** Sharing, updates, web search and snapshots are off.
- **One agent, `browser`**, with a short system prompt and permissions that deny everything
  except the gateway's tools. It has no shell, no file access and no web fetch.
- **The agent token, not the caller token.** With it the agent can only use browser tools on the
  session its task was given. It cannot open sessions or start tasks, and it is never shown an
  approval form: you answer in Chrome.
- **The container** runs read-only, without capabilities, as an unprivileged user.

A small local model does not reliably ask before it commits something. The gateway does not rely
on it to: actions that submit, upload or delete are held for your sign-off by the policy.
