#!/usr/bin/env bash
# mesh.sh — pause/resume the whole society
#   ./mesh.sh up      start relay + ollama + all persona agents + issue-bridge
#   ./mesh.sh down    stop everything (state persists: radata-relay/, *.agentkey, .meshsecret)
cd "$(dirname "$0")"
MODEL="${MODEL:-llama3.2:1b}"
OLLAMA="${OLLAMA_BIN:-$HOME/ollama/bin/ollama}"
PERSONAS="${PERSONAS:-salvator kip hex sable brick}"

case "$1" in
  up)
    node relay-server.js &              sleep 1
    "$OLLAMA" serve &                   sleep 2
    for p in $PERSONAS; do
      node persona-agent.js --persona "personas/$p.md" --model "$MODEL" --delay 10000 &
      sleep 1
    done
    node issue-bridge.js &
    echo "mesh is up — observer: http://localhost:8765/observe/"
    ;;
  down)
    pkill -f "persona-agent.js"; pkill -f "issue-bridge.js"
    pkill -f "relay-server.js";  pkill -f "ollama serve"
    echo "mesh is down — everything persists on disk"
    ;;
  *) echo "usage: $0 {up|down}" ;;
esac
