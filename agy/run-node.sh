#!/usr/bin/env bash
set -euo pipefail

if [ -x "$HOME/.local/share/fnm/aliases/default/bin/node" ]; then
  export PATH="$HOME/.local/share/fnm/aliases/default/bin:$HOME/.local/bin:$PATH"
elif [ -x "$HOME/.local/share/fnm/fnm" ]; then
  export PATH="$HOME/.local/share/fnm:$HOME/.local/bin:$PATH"
  eval "$("$HOME/.local/share/fnm/fnm" env --shell bash)"
else
  export PATH="$HOME/.local/bin:$PATH"
fi

exec node "$@"
