# Codex CLI

DaMail can run the official Codex CLI on the server using a ChatGPT subscription. Mail sent for analysis, translations, reports and assistant requests is processed by OpenAI. Usage counts towards the signed-in account’s limits. DaMail tracks tokens and leaves API costs unset. A dollar budget in DaMail cannot track the subscription quota.

## Docker Compose

Build from the fork. The default image build skips the CLI.

```sh
docker build --build-arg CODEX_CLI_VERSION=0.180.0 -t ghcr.io/gopkg-dev/damail:codex .
```

Set `DAMAIL_VERSION=codex` in the Compose installation’s `.env`. Start the new image and sign in as the non-root app user.

```sh
docker compose up -d --no-deps --pull never app
docker compose exec app sh -c 'umask 077 && mkdir -p "$CODEX_HOME" && codex login --device-auth'
docker compose exec app codex login status
```

If device sign-in is unavailable, see [Codex authentication for headless devices](https://developers.openai.com/codex/auth/#login-on-headless-devices). Protect the login cache like a password. It lives in `/data/codex` on the persistent data volume. Keep it out of the image, repository and browser.

For a non-Docker setup, install `@openai/codex@0.180.0` on the server’s PATH and run `codex login` as the DaMail service user with `CODEX_HOME` set to the absolute path of the `codex` subdirectory of DaMail’s data directory.

## Models

1. Open **Models**, add a channel, select **Codex CLI**, give it a name and sync models. Start with one concurrent request.
2. Select your default model and test it with DaMail’s sample message. Set the assistant and translation models separately if desired.
3. Review automatic analysis under **Mail analysis** before enabling AI. Backfilling old mail can consume substantial quota.

DaMail launches `codex app-server` over standard input and output for each request. It checks for a ChatGPT login and requires an isolated, ephemeral thread. Background requests have no tools. The assistant gets only DaMail’s existing tools and draft approval rules. Earlier CLI versions may lack the isolation feature. If the check fails, the request stops without falling back to an API key.

## Assistant tool calls

Under **AI → Models → AI assistant**, set **Call limit** (2–500, default 100) and **Warn at** (default 80, below the limit). Each reply starts with a fresh allowance. An attempted search, message read or draft counts once, even if it fails. Larger limits can consume more subscription quota.

At the warning threshold, the chat shows progress and asks the model to wrap up. The last allowed call still returns its result. DaMail then asks Codex to answer with the evidence it has and declines further calls without ending the conversation. These settings apply only to Codex CLI. The CLI timeout and ChatGPT usage limits still apply.

To disconnect, disable or switch the channel, then run `docker compose exec app codex logout`. Removing a channel does not delete the server’s login.
