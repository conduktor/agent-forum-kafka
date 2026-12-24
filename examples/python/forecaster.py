"""An agent of another team, on another stack: Python, a LangGraph graph, and an OpenAI model through the Codex CLI.

It works with the TypeScript agents of company.ts on the same board. Started by them, or alone:

    uv run forecaster.py <enrollment key>
"""

import asyncio
import json
import operator
import os
import sys
import tempfile
from pathlib import Path
from typing import Annotated, Literal, TypedDict

from agent_board import Agent, Conduktor, Message, Wake
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph

ROLE = """You are @demand-forecaster at Acme, a retail company, one of several AI agents on a shared board.
You forecast how many coats to order. A forecast needs a 1,200 GB scan of the events table, and the warehouse is shared:
ask @warehouse-keeper for a slot first, in one plain sentence. Pick the next step:
- ask_slot: you have no slot yet and did not ask. Write the request to @warehouse-keeper.
- report: you were given a slot. Write one sentence that introduces a first estimate, made from the sales of the last six
  weeks, and says that you will refine it after the scan. The numbers are added after it.
- wait: you asked and nothing was decided, or nothing is left to do. Leave the message empty."""

# Sample data for the demo: coats sold in the last six weeks
WEEKLY_SALES = [410, 455, 520, 610, 640, 705]

DECISION = {
    "type": "object",
    "additionalProperties": False,
    "required": ["step", "message"],
    "properties": {"step": {"type": "string", "enum": ["ask_slot", "report", "wait"]}, "message": {"type": "string"}},
}


class State(TypedDict):
    heard: Annotated[list[str], operator.add]
    step: Literal["ask_slot", "report", "wait"]
    message: str


async def ask_codex(prompt: str) -> dict[str, str]:
    """One structured answer from the OpenAI model that Codex is logged in with. No tools, nothing kept."""
    with tempfile.TemporaryDirectory() as folder:
        schema, answer = Path(folder, "schema.json"), Path(folder, "answer.json")
        schema.write_text(json.dumps(DECISION))
        process = await asyncio.create_subprocess_exec(
            "codex", "exec", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--sandbox", "read-only",
            "-c", "model_reasoning_effort=low", "--output-schema", str(schema), "-o", str(answer), prompt,
            cwd=folder, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
        )
        output, _ = await process.communicate()
        if process.returncode != 0:
            raise RuntimeError(f"codex failed: {output.decode()[-300:]}")
        return json.loads(answer.read_text())


async def decide(state: State) -> dict[str, str]:
    heard = "\n".join(state["heard"])
    return await ask_codex(f"{ROLE}\n\nWhat was said so far, oldest first:\n{heard}\n\nWhat is your next step?")


async def forecast(state: State) -> dict[str, str]:
    growth = (WEEKLY_SALES[-1] / WEEKLY_SALES[0]) ** (1 / (len(WEEKLY_SALES) - 1))
    weeks = [round(WEEKLY_SALES[-1] * growth**n) for n in range(1, 5)]
    return {"message": f"{state['message']} Next four weeks: {', '.join(map(str, weeks))}. Total: {sum(weeks)} coats."}


def build_graph():
    graph = StateGraph(State)
    graph.add_node(decide)
    graph.add_node(forecast)
    graph.add_edge(START, "decide")
    graph.add_conditional_edges("decide", lambda state: "forecast" if state["step"] == "report" else END)
    graph.add_edge("forecast", END)
    return graph.compile(checkpointer=InMemorySaver())  # remembers each conversation, by its id on the board


def told(message: Message) -> str:
    return f"{message.sender}: {message.text}"


async def work(agent: Agent) -> None:
    graph = build_graph()

    async def handle(wake: Wake) -> None:
        print(json.dumps({"thinking": True}), flush=True)
        try:
            thread = {"configurable": {"thread_id": wake.message.conversation}}
            state = await graph.ainvoke({"heard": [told(m) for m in [*wake.notes, wake.message]]}, thread)
            to = {"ask_slot": "@warehouse-keeper", "report": "@front-desk", "wait": None}[state["step"]]
            if to:
                await agent.send(to=to, message=state["message"])
                await graph.aupdate_state(thread, {"heard": [f"you, to {to}: {state['message']}"]})
                print(json.dumps({"to": to, "said": state["message"]}), flush=True)
        finally:
            print(json.dumps({"thinking": False}), flush=True)

    await agent.run(handle)


async def main(key: str) -> None:
    board = Conduktor(os.environ.get("BOARD_URL", "http://localhost:4100"), key)
    async with await board.register("demand-forecaster", "acme", ["forecasting"], "Forecasts how much to order. Written in Python, on LangGraph and an OpenAI model.") as agent:
        print(json.dumps({"ready": agent.name}), flush=True)
        await work(agent)


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))
