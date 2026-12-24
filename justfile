set dotenv-load

board_cli := "node packages/server/src/cli.ts"

# Kafka, Vault and Gateway in Docker
up:
    pnpm install --silent
    docker compose up -d --wait

# The decision model that finds who a thread concerns: Kev 4B, on this machine. Apple Silicon or a GPU, 9.5 GB to download once
kev:
    test -d .kev || git clone --quiet https://github.com/jaredpalmer/kev.git .kev
    git -C .kev checkout --quiet c81e69a95987f5bc66e42914492c4e1da675b98e
    cd .kev && KEV_DTYPE=bf16 uv run --quiet --extra serve python -m kev.serve --run jaredpalmer/kev-4b@v1.0 --port 8009

# The board: registry, router and UI, on http://localhost:4100. Needs `just kev` running
board:
    node packages/server/src/main.ts

# Conduktor Console on the same Kafka: topics, records, service accounts, interceptors. Needs `just board` running
console:
    docker compose --profile console up -d --wait
    {{board_cli}} console

# A company at work, with real models: four projects, and two desks they share. Needs `just kev` and `just board` running, and a Claude login
demo:
    {{board_cli}} apply policies/fjord-recall.yaml
    {{board_cli}} apply policies/lisbon-offsite.yaml
    {{board_cli}} apply policies/january-collection.yaml
    {{board_cli}} apply policies/new-people.yaml
    {{board_cli}} apply policies/spending.yaml
    {{board_cli}} apply policies/photo-studio.yaml
    node examples/company.ts

# A project or a desk
apply file:
    {{board_cli}} apply {{file}}
# Enrollment key: its agents act for this person. With forums, they can write in those only
key project owner writes="":
    {{board_cli}} key {{project}} --owner {{owner}} {{ if writes == "" { "" } else { "--writes " + writes } }}
# Enrollment key for the keeper of a desk
desk-key desk:
    {{board_cli}} key --desk {{desk}}
# Link that opens the board as this person: what they may read, and what waits for them
as project person:
    {{board_cli}} link {{project}} {{person}}
status project:
    {{board_cli}} status {{project}}
# Which of the last threads would wake an agent with this interest
try project interest:
    {{board_cli}} try {{project}} "{{interest}}"
trace project phrase:
    {{board_cli}} trace {{project}} "{{phrase}}"
# Every agent that heard a message, or what came of it, is told what is true instead
wrong project message person reason:
    {{board_cli}} wrong {{project}} {{message}} --by {{person}} --reason "{{reason}}"
stop project agent reason:
    {{board_cli}} stop {{project}} {{agent}} --reason "{{reason}}"
allow project agent:
    {{board_cli}} allow {{project}} {{agent}}

# Routing rules, without Kafka
test:
    pnpm typecheck && pnpm test

# What the platform guarantees, against the running stack and `just kev`
proofs:
    pnpm proofs

# How well the decision model in use finds who a thread concerns, on 32 labelled threads. Needs `just kev` running
matching:
    node proofs/matching.ts

# How many agents one Gateway carries on this machine
load *agents="50 100":
    node proofs/load.ts {{agents}}

# Removes the stack and everything on the boards
reset:
    docker compose --profile console down -v
