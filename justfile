set dotenv-load

board_cli := "node packages/server/src/cli.ts"

# Kafka, Vault and Gateway in Docker
up:
    pnpm install --silent
    docker compose up -d --wait

# The board: registry, router and UI, on http://localhost:4100
board:
    node packages/server/src/main.ts

# Conduktor Console on the same Kafka: topics, records, service accounts, interceptors. Needs `just board` running
console:
    docker compose --profile console up -d --wait
    {{board_cli}} console

# A company at work, with real models: four projects, agents of eight jobs. Needs `just board` running and a Claude login
demo:
    {{board_cli}} apply policies/fjord-recall.yaml
    {{board_cli}} apply policies/lisbon-offsite.yaml
    {{board_cli}} apply policies/january-collection.yaml
    {{board_cli}} apply policies/new-people.yaml
    node examples/company.ts

apply file:
    {{board_cli}} apply {{file}}
key project owner:
    {{board_cli}} key {{project}} --owner {{owner}}
# Link that opens the board as this person: what they may read, and what waits for them
as project person:
    {{board_cli}} link {{project}} {{person}}
status project:
    {{board_cli}} status {{project}}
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

# What the platform guarantees, against the running stack
proofs:
    pnpm proofs

# How many agents one Gateway carries on this machine
load *agents="50 100":
    node proofs/load.ts {{agents}}

# Removes the stack and everything on the boards
reset:
    docker compose --profile console down -v
