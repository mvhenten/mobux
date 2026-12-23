# All start/stop targets find the running PID by port, never by binary
# path. NEVER use `pkill -f mobux` or `pkill -f target/debug/mobux` — a
# smoke instance and the long-running instance share the same binary
# path, and a broad pkill kills both. Use `make stop` / `make smoke-stop`
# (port-keyed) or kill the PID you captured from `$!` directly.

MOBUX_PORT       ?= 5151
MOBUX_DEV_PORT   ?= 5152
MOBUX_SMOKE_PORT ?= 8281
MOBUX_SMOKE_DATA ?= /tmp/mobux-smoke
# tmux server (-L) the smoke instance and the specs drive (exported to both);
# set it per checkout to run smoke instances side by side.
MOBUX_SMOKE_TMUX ?= mobux-test
export MOBUX_SMOKE_TMUX
# Loopback port the smoke instance proxies as `up`; test/proxy.spec.cjs
# starts its fixture server there.
MOBUX_PROXY_FIXTURE_PORT ?= $(shell expr $(MOBUX_SMOKE_PORT) + 10)
# Loopback port the smoke instance serves MCP on; test/mcp.test.mjs drives it.
MOBUX_SMOKE_MCP_PORT ?= $(shell expr $(MOBUX_SMOKE_PORT) + 13)
# The smoke instance runs the Cloudflare Access listener on
# MOBUX_ACCESS_SMOKE_PORT against a team whose keys test/access.spec.cjs
# serves on MOBUX_ACCESS_JWKS_PORT.
MOBUX_ACCESS_SMOKE_PORT ?= $(shell expr $(MOBUX_SMOKE_PORT) + 12)
MOBUX_ACCESS_JWKS_PORT  ?= $(shell expr $(MOBUX_SMOKE_PORT) + 11)
MOBUX_ACCESS_SMOKE_AUD  ?= mobux-smoke-aud
MOBUX_ACCESS_SMOKE_EMAIL ?= smoke@example.com
MOBUX_USER       ?= $(USER)
MOBUX_PIN        ?= 30879
CARGO            := $(HOME)/.cargo/bin/cargo

# TWA build identity (overridable so `twa-dev` can produce a coexisting app).
# Prod defaults must keep current behavior exactly.
MOBUX_PACKAGE_ID  ?= io.github.mvhenten.mobux
MOBUX_APP_NAME    ?= Mobux
TWA_INSTALL_DIR   ?= web/static/install
TWA_WELLKNOWN_DIR ?= web/static/.well-known
MOBUX_DEV_DOMAIN  ?= sandbox:5152
PID              := $(shell lsof -ti :$(MOBUX_PORT) 2>/dev/null)
SMOKE_PID        := $(shell lsof -ti :$(MOBUX_SMOKE_PORT) 2>/dev/null)

.PHONY: build run dev dev-watch _dev-bounce clean start stop restart status logs test web setup setup-twa twa twa-dev \
        transcribe setup-transcribe tts-voice \
        smoke-start smoke-stop smoke-logs smoke-status \
        test-smoke test-critical-path test-update-runner test-install test-spa test-reader test-reader-grouping test-read-mode-scrollback test-stt-ux test-stt-per-kind test-e2e \
        podman-build podman-run podman-stop podman-test

PODMAN_IMAGE     ?= localhost/mobux:dev
PODMAN_PORT      ?= 8381
PODMAN_NAME      ?= mobux-podman

# Local speech-to-text (whisper.cpp) for transcribing uploaded recordings.
# Host-side tooling — NOT bundled into the mobux binary. Lives under
# $(WHISPER_DIR); `transcribe` is capability-gated and no-ops gracefully if
# whisper isn't installed (run `make setup-transcribe`).
WHISPER_DIR        ?= $(HOME)/.local/whisper.cpp
WHISPER_MODEL_NAME ?= base.en

setup:
	./bin/setup

setup-twa:
	./bin/setup-twa

# Transcribe an uploaded audio/video file with local whisper.cpp.
#   make transcribe FILE=/tmp/mobux-uploads/<file>
transcribe:
	@if [ -z "$(FILE)" ]; then echo "usage: make transcribe FILE=<audio-or-video-file>" >&2; exit 2; fi
	@WHISPER_DIR="$(WHISPER_DIR)" ./bin/transcribe "$(FILE)"

# Build whisper.cpp + download the model into $(WHISPER_DIR). Idempotent.
setup-transcribe:
	@command -v ffmpeg >/dev/null 2>&1 || { echo "ffmpeg is required (apt install ffmpeg)"; exit 1; }
	@if [ ! -d "$(WHISPER_DIR)" ]; then \
		git clone --depth 1 https://github.com/ggerganov/whisper.cpp "$(WHISPER_DIR)"; \
	fi
	cmake -B "$(WHISPER_DIR)/build" -S "$(WHISPER_DIR)" -DCMAKE_BUILD_TYPE=Release
	cmake --build "$(WHISPER_DIR)/build" -j --config Release
	bash "$(WHISPER_DIR)/models/download-ggml-model.sh" "$(WHISPER_MODEL_NAME)" "$(WHISPER_DIR)/models"
	@echo "whisper.cpp ready at $(WHISPER_DIR) (model: $(WHISPER_MODEL_NAME))"

web:
	node web/build.js

# Fetch the vendored voice into .tmp/tts-voice and check it against
# src/local_tts/voice.lock.json. Needed to run the real-voice test or to build
# a release asset by hand; a normal build does not want it.
tts-voice:
	@node scripts/tts-voice.mjs ensure .tmp/tts-voice

clean:
	$(CARGO) clean -p mobux

build: web
	$(CARGO) build

# MOBUX_TLS=1 everywhere below: the binary serves plain HTTP by default, and
# the local instances have always been reached over https from a phone.
run: build
	env MOBUX_AUTH_USER=$(MOBUX_USER) MOBUX_PIN=$(MOBUX_PIN) MOBUX_PORT=$(MOBUX_PORT) \
		MOBUX_TLS=1 $(CARGO) run

# Foreground dev instance with the client telemetry channel live (MOBUX_DEV=1).
# Runs on MOBUX_DEV_PORT (5152) so it never touches the long-running :5151
# lifeline. Hit it at http(s)://<host>:5152/?telemetry=1 for the on-screen log
# overlay; telemetry lines also print to this terminal (stderr). Ctrl-C to stop.
dev: build
	env MOBUX_AUTH_USER=$(MOBUX_USER) MOBUX_PIN=$(MOBUX_PIN) MOBUX_DEV=1 MOBUX_PORT=$(MOBUX_DEV_PORT) \
		MOBUX_TLS=1 $(CARGO) run

# Auto-rebuild loop for the dev box. Watches src/ (Rust) and on every change
# rebuilds the binary and bounces the :5152 dev server in the background — so
# you edit, save, and just reload the phone. Never touches the :5151 lifeline.
# JS/CSS under web/static/ is served straight from disk (no-store), so those
# edits need no rebuild at all — just reload. Requires cargo-watch.
dev-watch: build
	cargo watch -w src -w Cargo.toml -x build -s '$(MAKE) _dev-bounce'

_dev-bounce:
	-@kill $$(lsof -ti :$(MOBUX_DEV_PORT)) 2>/dev/null || true
	@sleep 1
	@nohup env MOBUX_AUTH_USER=$(MOBUX_USER) MOBUX_PIN=$(MOBUX_PIN) MOBUX_DEV=1 MOBUX_PORT=$(MOBUX_DEV_PORT) \
		MOBUX_TLS=1 ./target/debug/mobux > /tmp/mobux-dev.log 2>&1 &
	@sleep 2 && lsof -i :$(MOBUX_DEV_PORT) >/dev/null 2>&1 \
		&& echo "dev :$(MOBUX_DEV_PORT) rebuilt + restarted" || echo "FAILED to restart :$(MOBUX_DEV_PORT)"

# Vite dev server for the SPA (web/spa), with HMR. Proxies every backend route
# to the `make dev-watch` instance on MOBUX_DEV_PORT and attaches Basic auth
# server-side, so the browser needs no credentials. Bound to 0.0.0.0 so a phone
# on the tailnet can reach it. Start `make dev-watch` first.
spa-dev:
	@cd web/spa && env MOBUX_BACKEND=https://127.0.0.1:$(MOBUX_DEV_PORT) \
		MOBUX_DEV_AUTH='$(MOBUX_USER):$(MOBUX_PIN)' \
		npm run dev -- --host 0.0.0.0

# dev-up/dev-down: the :5152 backend + the :5173 SPA dev server, both fully
# detached (setsid) so neither dies with the shell that launched them. Logs
# under $(DEV_LOG_DIR). Never touches the :5151 instance.
DEV_LOG_DIR ?= $(HOME)/development/.tmp/mobux-dev

dev-up: build
	@mkdir -p $(DEV_LOG_DIR)
	@if lsof -i :$(MOBUX_DEV_PORT) >/dev/null 2>&1; then echo "backend :$(MOBUX_DEV_PORT) already up"; else \
		setsid nohup env MOBUX_AUTH_USER=$(MOBUX_USER) MOBUX_PIN=$(MOBUX_PIN) MOBUX_DEV=1 \
			MOBUX_PORT=$(MOBUX_DEV_PORT) MOBUX_TLS=1 ./target/debug/mobux \
			> $(DEV_LOG_DIR)/backend.log 2>&1 < /dev/null & \
	fi
	@if lsof -i :5173 >/dev/null 2>&1; then echo "spa :5173 already up"; else \
		cd web/spa && setsid nohup env MOBUX_BACKEND=https://127.0.0.1:$(MOBUX_DEV_PORT) \
			MOBUX_DEV_AUTH='$(MOBUX_USER):$(MOBUX_PIN)' \
			npm run dev -- --host 0.0.0.0 \
			> $(DEV_LOG_DIR)/spa.log 2>&1 < /dev/null & \
	fi
	@sleep 6
	@$(MAKE) --no-print-directory dev-status

dev-down:
	-@kill $$(lsof -ti :$(MOBUX_DEV_PORT)) 2>/dev/null || true
	-@kill $$(lsof -ti :5173) 2>/dev/null || true
	@echo "dev servers stopped"

dev-status:
	@lsof -i :$(MOBUX_DEV_PORT) >/dev/null 2>&1 && echo "backend  :$(MOBUX_DEV_PORT) up" || echo "backend  :$(MOBUX_DEV_PORT) DOWN"
	@lsof -i :5173 >/dev/null 2>&1 && echo "spa      :5173 up  -> https://$(shell hostname):5173/static/spa/" || echo "spa      :5173 DOWN"

dev-logs:
	@tail -f $(DEV_LOG_DIR)/backend.log $(DEV_LOG_DIR)/spa.log

start: build
	@if [ -n "$(PID)" ]; then echo "already running (pid $(PID))"; exit 1; fi
	nohup env MOBUX_AUTH_USER=$(MOBUX_USER) MOBUX_PIN=$(MOBUX_PIN) MOBUX_PORT=$(MOBUX_PORT) \
		MOBUX_TLS=1 ./target/debug/mobux > /tmp/mobux.log 2>&1 &
	@sleep 2 && lsof -i :$(MOBUX_PORT) >/dev/null 2>&1 && echo "mobux running on port $(MOBUX_PORT)" || echo "FAILED to start"

stop:
	@if [ -z "$(PID)" ]; then echo "not running"; exit 0; fi
	kill $(PID) && echo "stopped (pid $(PID))"

restart: stop
	@sleep 2
	@$(MAKE) start

status:
	@if [ -n "$(PID)" ]; then echo "running (pid $(PID)) on port $(MOBUX_PORT)"; else echo "not running"; fi

logs:
	@tail -f /tmp/mobux.log

# ---------------------------------------------------------------------------
# smoke-*: throw-away mobux instance for local end-to-end verification.
# Distinct port + isolated data dir so the long-running `make start`
# instance is never touched. Always kill by port (SMOKE_PID), never by
# binary pattern.
# ---------------------------------------------------------------------------
smoke-start: build
	@if [ -n "$(SMOKE_PID)" ]; then echo "smoke already running (pid $(SMOKE_PID)) on $(MOBUX_SMOKE_PORT)"; exit 1; fi
	@if [ "$(MOBUX_SMOKE_PORT)" = "$(MOBUX_PORT)" ]; then echo "MOBUX_SMOKE_PORT must differ from MOBUX_PORT"; exit 1; fi
	@mkdir -p $(MOBUX_SMOKE_DATA)/home
	@# The tests create and kill sessions on this server; with exit-empty on,
	@# killing the last one would take the server down under the next test.
	@# Without the XDG variables fish keeps to that HOME as well.
	@env -u TMUX -u TMUX_PANE -u XDG_CONFIG_HOME -u XDG_DATA_HOME \
		HOME=$(MOBUX_SMOKE_DATA)/home HISTFILE=/dev/null \
		tmux -L $(MOBUX_SMOKE_TMUX) start-server \; set-option -s exit-empty off
	@nohup env MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) MOBUX_TLS=0 \
		MOBUX_CONFIG_DIR=$(MOBUX_SMOKE_DATA)/home/.config/mobux \
		HOME=$(MOBUX_SMOKE_DATA)/home HISTFILE=/dev/null \
		MOBUX_TMUX_SOCKET=$(MOBUX_SMOKE_TMUX) \
		MOBUX_UPDATE_TEST_INDEX='{"name":"mobux","vers":"999.0.0","yanked":false}' \
		MOBUX_UPDATE_CHECK_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT)/api/update/test-index \
		MOBUX_UPDATE_DISABLE_RUN=1 \
		MOBUX_FILES=site=$(CURDIR)/test/assets/files-site MOBUX_FILES_LISTING=1 \
		MOBUX_PROXY=up=$(MOBUX_PROXY_FIXTURE_PORT) \
		MOBUX_MCP_PORT=$(MOBUX_SMOKE_MCP_PORT) \
		MOBUX_ACCESS_PORT=$(MOBUX_ACCESS_SMOKE_PORT) \
		MOBUX_ACCESS_TEAM_DOMAIN=http://127.0.0.1:$(MOBUX_ACCESS_JWKS_PORT) \
		MOBUX_ACCESS_AUD=$(MOBUX_ACCESS_SMOKE_AUD) \
		MOBUX_ACCESS_ALLOWED_EMAILS=$(MOBUX_ACCESS_SMOKE_EMAIL) \
		MOBUX_PORT=$(MOBUX_SMOKE_PORT) MOBUX_AUTH_USER=smoke MOBUX_PIN=00000 \
		./target/debug/mobux > $(MOBUX_SMOKE_DATA)/mobux.log 2>&1 < /dev/null &
	@sleep 2 && lsof -i :$(MOBUX_SMOKE_PORT) >/dev/null 2>&1 \
		&& echo "smoke mobux running on port $(MOBUX_SMOKE_PORT) (data $(MOBUX_SMOKE_DATA))" \
		|| { echo "smoke FAILED to start"; tail $(MOBUX_SMOKE_DATA)/mobux.log; exit 1; }

smoke-stop:
	@if [ -n "$(SMOKE_PID)" ]; then kill $(SMOKE_PID) && echo "smoke stopped (pid $(SMOKE_PID))"; else echo "smoke not running"; fi
	@env -u TMUX -u TMUX_PANE tmux -L $(MOBUX_SMOKE_TMUX) kill-server 2>/dev/null || true

smoke-logs:
	@tail -f $(MOBUX_SMOKE_DATA)/mobux.log

smoke-status:
	@if [ -n "$(SMOKE_PID)" ]; then echo "smoke running (pid $(SMOKE_PID)) on port $(MOBUX_SMOKE_PORT)"; else echo "smoke not running"; fi

test: test-e2e

# Run the playwright suite against an isolated smoke instance instead of
# the long-running `make start` server. Always tears down on exit so a
# failed test doesn't leak a smoke process. Tmux is still shared with
# the host (smoke creates real `mobux-smoke` sessions); for full
# isolation see the podman follow-up.
.PHONY: test-smoke
test-smoke:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		npx playwright test test/smoke.spec.cjs

# Pure-Node tests of the browser modules that need no page (node:test). Run
# ahead of the critical path so CI's e2e job covers them.
.PHONY: test-node
test-node:
	node --test --test-timeout=30000 test/terminal-text.test.mjs test/osc133-attribution.test.mjs

# The published crate must carry everything the binary embeds: the built
# settings app and both terminal renderers. Needs `make web` (or npm ci) first.
PACKAGE_REQUIRED = web/static/spa/index.html web/static/vendor/sterk.bundle.js web/static/vendor/xterm.bundle.js

.PHONY: check-package
check-package:
	@list=$$($(CARGO) package --list --allow-dirty) || exit 1; \
	for f in $(PACKAGE_REQUIRED); do \
		echo "$$list" | grep -qx "$$f" || { echo "check-package: $$f is missing from the crate"; exit 1; }; \
	done; \
	echo "check-package: crate ships the settings app and both renderers"

.PHONY: test-critical-path
test-critical-path: test-node check-package
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		MOBUX_PROXY_FIXTURE_PORT=$(MOBUX_PROXY_FIXTURE_PORT) \
		MOBUX_ACCESS_PORT=$(MOBUX_ACCESS_SMOKE_PORT) \
		MOBUX_ACCESS_JWKS_PORT=$(MOBUX_ACCESS_JWKS_PORT) \
		MOBUX_ACCESS_AUD=$(MOBUX_ACCESS_SMOKE_AUD) \
		MOBUX_ACCESS_EMAIL=$(MOBUX_ACCESS_SMOKE_EMAIL) \
		npx playwright test test/critical-path.spec.cjs test/native-select.spec.cjs test/files.spec.cjs test/proxy.spec.cjs test/access.spec.cjs && \
		$(MCP_TEST)

# The loopback MCP server, driven with the official MCP client against the
# smoke instance. Runs as part of `make test-critical-path`; standalone here
# for local iteration.
MCP_TEST = MOBUX_MCP_URL=http://127.0.0.1:$(MOBUX_SMOKE_MCP_PORT)/mcp \
	MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
	MOBUX_USER=smoke MOBUX_PASS=00000 \
	node --test --test-timeout=30000 test/mcp.test.mjs

.PHONY: test-mcp
test-mcp:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; $(MCP_TEST)

# Select mode in the live terminal view: long-press shows the rows as real
# text on the renderer's grid for the browser's own selection and link
# anchors, and a double-tap reaches the input bar. Runs as part of
# `make test-critical-path`; standalone here for local iteration.
.PHONY: test-native-select
test-native-select:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		npx playwright test test/native-select.spec.cjs

# /files/<name>/: the smoke instance serves test/assets/files-site as `site`.
# Runs as part of `make test-critical-path`; standalone here for local
# iteration.
.PHONY: test-files
test-files:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		npx playwright test test/files.spec.cjs

# /proxy/<name>/: the smoke instance proxies `up` to the fixture server the
# spec starts on MOBUX_PROXY_FIXTURE_PORT. Runs as part of
# `make test-critical-path`; standalone here for local iteration.
.PHONY: test-proxy
test-proxy:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		MOBUX_PROXY_FIXTURE_PORT=$(MOBUX_PROXY_FIXTURE_PORT) \
		npx playwright test test/proxy.spec.cjs

# The Cloudflare Access listener: the smoke instance listens on
# MOBUX_ACCESS_SMOKE_PORT and trusts the keys the spec serves on
# MOBUX_ACCESS_JWKS_PORT. Runs as part of `make test-critical-path`;
# standalone here for local iteration.
.PHONY: test-access
test-access:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		MOBUX_PROXY_FIXTURE_PORT=$(MOBUX_PROXY_FIXTURE_PORT) \
		MOBUX_ACCESS_PORT=$(MOBUX_ACCESS_SMOKE_PORT) \
		MOBUX_ACCESS_JWKS_PORT=$(MOBUX_ACCESS_JWKS_PORT) \
		MOBUX_ACCESS_AUD=$(MOBUX_ACCESS_SMOKE_AUD) \
		MOBUX_ACCESS_EMAIL=$(MOBUX_ACCESS_SMOKE_EMAIL) \
		npx playwright test test/access.spec.cjs

# Self-updater script logic: snapshot / rollback / cargo-fail / abort paths
# against a dummy binary and stub cargo, in --no-systemd mode (no systemctl,
# no network, no prod anything). See test/update-runner.test.sh.
.PHONY: test-update-runner
test-update-runner:
	@command -v shellcheck >/dev/null 2>&1 && shellcheck src/update_runner.sh test/update-runner.test.sh || echo "shellcheck not installed; skipping lint"
	@bash test/update-runner.test.sh

# curl|bash installer: OS/arch guard, checksum failure, upgrade and cleanup
# paths against a file:// asset dir and a throwaway install dir (no network,
# no real install). Also runs from `cargo test` via tests/install_sh.rs.
.PHONY: test-install
test-install:
	@command -v shellcheck >/dev/null 2>&1 && shellcheck install.sh test/install.test.sh || echo "shellcheck not installed; skipping lint"
	@bash test/install.test.sh

# STT settings UX: run stt-ux.spec.cjs against the smoke instance.
# Uses MOBUX_STT_URL so the spec's openSettings() hits the smoke server.
.PHONY: test-stt-ux
test-stt-ux:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_STT_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_STT_USER=smoke MOBUX_STT_PASS=00000 \
		npx playwright test test/stt-ux.spec.cjs

# Speech provider settings against the smoke instance. tts-settings.spec.cjs
# edits the smoke instance's config.json under MOBUX_SMOKE_DATA.
.PHONY: test-stt-per-kind
test-stt-per-kind:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_STT_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_STT_USER=smoke MOBUX_STT_PASS=00000 \
		MOBUX_SMOKE_DATA=$(MOBUX_SMOKE_DATA) \
		npx playwright test test/stt-per-kind.spec.cjs test/tts-settings.spec.cjs

# SPA coverage: the Preact/Wouter UI served at /app on the smoke instance
# (built into web/static/spa by `make build`, which smoke-start depends on).
# Same isolated smoke instance + isolated MOBUX_DATA_DIR as the rest of the
# suite, so it never touches the live :5151 server or the live DB.
#
# Also runs reader-font.spec.cjs (issue #218), reader-command-grouping.
# spec.cjs (issue #219), session-history.spec.cjs (issue #220),
# read-mode-render.spec.cjs (issue #234), read-mode.spec.cjs (issue #236) and
# read-mode-scrollback.spec.cjs:
# all ride the same smoke instance rather than getting their own CI step.
# `make test-reader` / `make test-reader-grouping` / `make
# test-read-mode-render` / `make test-read-mode` still exist standalone for
# local iteration.
.PHONY: test-spa
test-spa:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		npx playwright test test/spa.spec.cjs test/settings-ui.spec.cjs test/mcp-settings.spec.cjs test/spa-base.spec.cjs test/pages-listing.spec.cjs test/pages-settings.spec.cjs test/reader-font.spec.cjs test/reader-command-grouping.spec.cjs test/session-history.spec.cjs test/read-mode-render.spec.cjs test/read-mode.spec.cjs test/read-mode-scrollback.spec.cjs test/background-resume.spec.cjs

# URL base helper (web/spa/src/lib/base.js): pure Node, no browser and no
# server, so it runs on its own. Rides `make test-spa` in CI.
.PHONY: test-spa-base
test-spa-base:
	npx playwright test test/spa-base.spec.cjs

# Reader font (issue #218): plain-output text renders proportional while
# prompt/code stay monospace. Drives reader.js's real render pipeline with a
# synthetic document snapshot (no tmux/PTY session needed). Same isolated
# smoke instance as the rest of the suite.
.PHONY: test-reader
test-reader:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		npx playwright test test/reader-font.spec.cjs

# Reader command grouping (issue #219): OSC 133 C/D markers group each
# command with its output into one block with a muted exit-status chip, and
# the reader falls back to today's heuristic blocks without them. Drives
# reader.js's real render pipeline with a synthetic document snapshot (no
# tmux/PTY session needed). Same isolated smoke instance as the rest of the
# suite.
.PHONY: test-reader-grouping
test-reader-grouping:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		npx playwright test test/reader-command-grouping.spec.cjs

# Read mode renderer (issue #234): the recorded conversation as a dialogue —
# command left, output right, muted exit chip, escapes stripped. Drives
# read-mode.js with synthetic entries handed to setEntries/appendEntries, so
# no tmux/PTY session and no terminal document are involved. Same isolated
# smoke instance as the rest of the suite.
.PHONY: test-read-mode-render
test-read-mode-render:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		npx playwright test test/read-mode-render.spec.cjs

# Read mode's scrollback: the backward page that makes everything before the
# mount tail reachable, and the prose/monospace split in the output. Seeds a
# record straight into the smoke instance's data dir, so no tmux session is
# involved. Runs as part of `make test-spa`; standalone here for local
# iteration.
.PHONY: test-read-mode-scrollback
test-read-mode-scrollback:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		npx playwright test test/read-mode-scrollback.spec.cjs test/background-resume.spec.cjs

# Read mode's live loop (issue #236): the mount fetch, the cursored refresh,
# the hidden-tab stop, the single-flight guard and the error strip — driven
# both against a scripted fetcher (no tmux) and end to end against a real
# tmux+bash/zsh session through the real endpoint. Runs as part of
# `make test-spa`; standalone here for local iteration.
.PHONY: test-read-mode
test-read-mode:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		npx playwright test test/read-mode.spec.cjs

# Conversation history endpoint (issues #220, #233): the recording path
# against a real tmux+bash/zsh session, and the paging contract — offset
# cursor, tail, byte-bounded pages — against a seeded log. Runs as part of
# `make test-spa`; standalone here for local iteration.
.PHONY: test-session-history
test-session-history:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		npx playwright test test/session-history.spec.cjs

# Renderer conformance (issue #207, D10): one spec exercises the explicit
# renderer interface (R1–R16) against BOTH adapters via the xterm/sterk
# Playwright projects. A renderer is conformant when this suite is green on its
# project. Same isolated smoke instance as the rest of the suite.
.PHONY: test-conformance
test-conformance:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		npx playwright test test/conformance.spec.cjs

# Fleet e2e (issue #176 phase 4): emulated fleet of throwaway sshd+tmux
# "nodes", each its own podman container (test/fleet/node.cjs,
# Containerfile.fleet-node — see issue #183 for why a container and not
# a host-native sshd), plus an isolated hub mobux on a random scratch
# port. sanity.spec.cjs proves the node harness alone; hub-proxy.spec.cjs
# drives the real browser → hub → ssh → tmux pipe with I/O round-trip
# and resize assertions. Boots its own instances, so no smoke-start —
# but the hub needs the built binary and embedded SPA, hence `build`.
.PHONY: test-fleet
test-fleet: build
	npx playwright test test/fleet

.PHONY: test-e2e
test-e2e:
	@$(MAKE) smoke-start
	@trap '$(MAKE) smoke-stop' EXIT; \
		MOBUX_URL=http://127.0.0.1:$(MOBUX_SMOKE_PORT) \
		MOBUX_DATA_DIR=$(MOBUX_SMOKE_DATA) \
		MOBUX_USER=smoke MOBUX_PASS=00000 \
		npx playwright test

# ---------------------------------------------------------------------------
# podman-*: containerised mobux instance for full test isolation. Each run
# gets its own tmux server inside the container, so playwright tests
# can create/kill sessions without colliding with the host's tmux.
# `podman-test` mirrors `test-smoke` but inside the container.
# ---------------------------------------------------------------------------
podman-build:
	podman build -t $(PODMAN_IMAGE) -f Containerfile .

podman-run: podman-build
	-@podman rm -f $(PODMAN_NAME) >/dev/null 2>&1
	@podman run -d --name $(PODMAN_NAME) -p $(PODMAN_PORT):8080 \
		-e MOBUX_AUTH_USER=test -e MOBUX_PIN=00000 \
		$(PODMAN_IMAGE) >/dev/null
	@echo "mobux running in container on http://localhost:$(PODMAN_PORT) (test/00000)"

podman-stop:
	-@podman rm -f $(PODMAN_NAME) >/dev/null 2>&1 && echo "stopped $(PODMAN_NAME)" || echo "not running"

podman-test: podman-build
	-@podman rm -f $(PODMAN_NAME) >/dev/null 2>&1
	@podman run -d --name $(PODMAN_NAME) -p $(PODMAN_PORT):8080 \
		-e MOBUX_AUTH_USER=test -e MOBUX_PIN=00000 \
		$(PODMAN_IMAGE) >/dev/null
	@trap 'podman rm -f $(PODMAN_NAME) >/dev/null 2>&1' EXIT; \
		for i in $$(seq 1 30); do \
			if curl -fsS -u test:00000 -o /dev/null http://localhost:$(PODMAN_PORT)/ 2>/dev/null; then break; fi; \
			sleep 0.5; \
		done; \
		MOBUX_URL=http://localhost:$(PODMAN_PORT) \
		MOBUX_USER=test MOBUX_PASS=00000 \
		MOBUX_TEST_TMUX="podman exec $(PODMAN_NAME) tmux" \
		npx playwright test

# ---------------------------------------------------------------------------
# twa: build the signed TWA APK + matching assetlinks.json for MOBUX_DOMAIN.
#
# The build itself lives in ./bin/twa-build, which the server also runs behind
# the install page's "Generate package" button — that button installs the
# toolchain itself, so it needs no preparation. From a checkout the toolchain
# comes from `make setup-twa`, the same script.
# The signing keystore lives at ~/.config/mobux/twa-signing.keystore
# (override with MOBUX_CONFIG_DIR). Lose the keystore and existing installs
# can no longer upgrade — only fresh-install. BACK IT UP.
# ---------------------------------------------------------------------------
twa:
	@env MOBUX_PACKAGE_ID=$(MOBUX_PACKAGE_ID) \
		MOBUX_APP_NAME=$(MOBUX_APP_NAME) \
		TWA_WORK_DIR=twa \
		TWA_INSTALL_DIR=$(TWA_INSTALL_DIR) \
		TWA_WELLKNOWN_DIR=$(TWA_WELLKNOWN_DIR) \
		./bin/twa-build

# twa-dev: build the coexisting "Mobux Dev" app (package id ...mobux.dev, host
# sandbox:5152) into the repo-local staging dir twa/dist-dev/ so it never
# clobbers the prod web/static/install/mobux.apk. Reuses the same signing key.
twa-dev:
	@$(MAKE) twa \
		MOBUX_DOMAIN=$(MOBUX_DEV_DOMAIN) \
		MOBUX_PACKAGE_ID=io.github.mvhenten.mobux.dev \
		MOBUX_APP_NAME="Mobux Dev" \
		TWA_INSTALL_DIR=twa/dist-dev/install \
		TWA_WELLKNOWN_DIR=twa/dist-dev/.well-known
