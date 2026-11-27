#!/bin/sh
# Cross-platform POSIX hook launcher for agy-self-evolve.
# Discovers Node across cached node_path.txt, PATH, Homebrew, Volta, fnm, nvm, asdf, mise.
# Emits valid JSON fallback when Node is absent (hooks.md contract compliance).

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)

if [ -n "$PLUGIN_DATA" ]; then
  DATA_DIR="$PLUGIN_DATA"
elif [ -n "$AGY_EVOLVE_DATA_DIR" ]; then
  DATA_DIR="$AGY_EVOLVE_DATA_DIR"
else
  PLUGIN_DIR_NAME=$(basename "$ROOT_DIR")
  DATA_DIR="$HOME/.gemini/antigravity/plugin_data/$PLUGIN_DIR_NAME"
fi

NODE_BIN=""

if [ -f "$DATA_DIR/node_path.txt" ]; then
  IFS= read -r CACHED_NODE < "$DATA_DIR/node_path.txt" || true
  CR=$(printf '\r')
  BOM=$(printf '\357\273\277')
  CACHED_NODE=${CACHED_NODE#"$BOM"}
  CACHED_NODE=${CACHED_NODE%"$CR"}
  CACHED_NODE=${CACHED_NODE#\"}
  CACHED_NODE=${CACHED_NODE%\"}
  CACHED_NODE=${CACHED_NODE#\'}
  CACHED_NODE=${CACHED_NODE%\'}
  if [ -n "$CACHED_NODE" ] && [ -x "$CACHED_NODE" ]; then
    NODE_BIN="$CACHED_NODE"
  fi
fi

if [ -z "$NODE_BIN" ] && command -v node >/dev/null 2>&1; then
  NODE_BIN="node"
fi

if [ -z "$NODE_BIN" ] && [ "$AGY_EVOLVE_DISABLE_SYS_NODE_PROBE" != "1" ]; then
  for CAND in \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "$HOME/.volta/bin/node" \
    "$HOME/.local/share/mise/shims/node" \
    "$HOME/.asdf/shims/node" \
    "$HOME/.fnm/current/bin/node" \
    "$HOME/.local/share/fnm/aliases/default/bin/node" \
    "$HOME/.nvm/current/bin/node"
  do
    if [ -x "$CAND" ]; then
      NODE_BIN="$CAND"
      break
    fi
  done

  if [ -z "$NODE_BIN" ] && [ -d "$HOME/.nvm/versions/node" ]; then
    for NVM_NODE in "$HOME/.nvm/versions/node"/*/bin/node; do
      if [ -x "$NVM_NODE" ]; then
        NODE_BIN="$NVM_NODE"
      fi
    done
  fi
fi

if [ -n "$NODE_BIN" ]; then
  cd "$ROOT_DIR" || exit 0
  HOOK_JS="$SCRIPT_DIR/run_hook.mjs"
  case "$NODE_BIN" in
    *.exe|*.EXE)
      if command -v cygpath >/dev/null 2>&1; then
        HOOK_JS=$(cygpath -m "$HOOK_JS")
      fi
      ;;
  esac
  exec "$NODE_BIN" "$HOOK_JS" "$@"
fi

for ARG in "$@"; do
  if [ "$ARG" = "Stop" ]; then
    printf '%s\n' '{"decision":"stop"}'
    exit 0
  fi
done

printf '%s\n' '{}'
exit 0
