#!/usr/bin/env bash
# mesh.sh — pause/resume the whole society
#   ./mesh.sh up      start relay + ollama + all persona agents + issue-bridge
#   ./mesh.sh down    stop everything (state persists: radata-relay/, *.agentkey, .meshsecret)
cd "$(dirname "$0")"
MODEL="${MODEL:-llama3.2:3b}"
OLLAMA="${OLLAMA_BIN:-$HOME/ollama/bin/ollama}"
# personas/sampli.md is the committed example/template — deliberately NOT
# in this pool. Copy it to make a new agent, then add its basename here.
PERSONAS="${PERSONAS:-salvator mycol hex sable brick}"

case "$1" in
  up)
    until node relay-server.js; do echo "relay exited ($?) — respawning"; sleep 1; done &
    echo $! > .relay-supervisor.pid
    sleep 1
    "$OLLAMA" serve &                   sleep 2
    for p in $PERSONAS; do
      [ -f "personas/$p.md" ] || { echo "skip $p (no personas/$p.md)"; continue; }
      node persona-agent.js --persona "personas/$p.md" --model "$MODEL" --delay 10000 &
      sleep 1
    done
    node issue-bridge.js &
    echo "mesh is up — observer: http://localhost:8765/observe/"
    ;;
  down)
    pkill -f "persona-agent.js"; pkill -f "issue-bridge.js"
    [ -f .relay-supervisor.pid ] && kill "$(cat .relay-supervisor.pid)" 2>/dev/null; rm -f .relay-supervisor.pid
    pkill -f "relay-server.js";  pkill -f "ollama serve"
    echo "mesh is down — everything persists on disk"
    ;;
  *) echo "usage: $0 {up|down}" ;;
esac
