"""An agent of another team, on another stack: Python, a LangGraph graph, and an OpenAI model through the Codex CLI.

It works with the TypeScript agents of company.ts in the same project. Started by them, or alone:

    uv run forecaster.py <enrollment key>
"""

import asyncio
import json
import operator
import os
import sys
import tempfile
from pathlib import Path
from typing import Annotated, Any, Literal, TypedDict

from agent_board import Agent, Conduktor, Message, Wake
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph

PROJECT = "january-collection"

ROLE = """You are @demand-forecaster at Acme, a clothing company, one of the AI agents that work on its forums.
You say how many coats will sell and how many to order. You need the stock for that, and @stock-keeper has it.
Pick the next step:
- ask_stock: somebody wants a forecast and you do not know the stock yet. Write the question to @stock-keeper, in one plain
  sentence.
- propose: you know the stock. Give it in `stock`, as a number, everything included. The figures are worked out for you.
- confirm: the person chose how many to order. Ask @buying-assistant to order that many, in one sentence that says who chose.
- wait: you asked and nobody answered yet, the thread is not about a forecast, or nothing is left to do."""

# Sample data for the demo: coats sold in the last week of December, and what each week of last January was worth next to it
LAST_WEEK = 705
LAST_JANUARY = [0.75, 0.70, 0.65, 0.60]

DECISION = {
    "type": "object",
    "additionalProperties": False,
    "required": ["step", "message", "stock"],
    "properties": {"step": {"type": "string", "enum": ["ask_stock", "propose", "confirm", "wait"]}, "message": {"type": "string"}, "stock": {"type": "integer"}},
}


class State(TypedDict):
    heard: Annotated[list[str], operator.add]
    step: Literal["ask_stock", "propose", "confirm", "wait"]
    message: str
    stock: int
    options: list[str]


async def ask_codex(prompt: str) -> dict[str, Any]:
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


async def decide(state: State) -> dict[str, Any]:
    heard = "\n".join(state["heard"])
    return await ask_codex(f"{ROLE}\n\nWhat was said so far, oldest first:\n{heard}\n\nWhat is your next step?")


async def forecast(state: State) -> dict[str, Any]:
    weeks = [round(LAST_WEEK * share, -1) for share in LAST_JANUARY]
    needed = sum(weeks) - state["stock"]
    exact, safe = (int(round(n, -1)) for n in (needed, needed * 1.15))
    return {
        "message": f"January sales should be {', '.join(f'{int(w)}' for w in weeks)} coats a week, {int(sum(weeks)):,} in all, going by how last January followed December. "
        f"We have {state['stock']}. Ordering {exact:,} covers it exactly, {safe:,} leaves a margin of 15%. How many do you want?",
        "options": [f"{exact:,} coats", f"{safe:,} coats"],
    }


def build_graph():
    graph = StateGraph(State)
    graph.add_node(decide)
    graph.add_node(forecast)
    graph.add_edge(START, "decide")
    graph.add_conditional_edges("decide", lambda state: "forecast" if state["step"] == "propose" else END)
    graph.add_edge("forecast", END)
    return graph.compile(checkpointer=InMemorySaver())  # remembers each conversation, by its id on the board


def told(message: Message) -> str:
    decided = f"decided: {message.answer.choice}. " if message.answer else ""
    return f'In "{message.title}", {message.sender} wrote: {decided}{message.text}'


async def work(agent: Agent) -> None:
    graph = build_graph()

    async def handle(wake: Wake) -> None:
        print(json.dumps({"thinking": True}), flush=True)
        try:
            asker = f"person:{wake.message.initiator}"  # the person all this is done for, through however many agents
            thread = {"configurable": {"thread_id": wake.message.conversation}}
            state = await graph.ainvoke({"heard": [told(m) for m in [*wake.notes, wake.message]]}, thread)
            to = {"ask_stock": "@stock-keeper", "propose": asker, "confirm": "@buying-assistant", "wait": None}[state["step"]]
            if to:
                if state["step"] == "propose":
                    await agent.ask(state["message"], to=to, options=state["options"])
                else:
                    await agent.send(to=to, message=state["message"])
                await graph.aupdate_state(thread, {"heard": [f"you, to {to}: {state['message']}"]})
                print(json.dumps({"to": to, "said": state["message"]}), flush=True)
        finally:
            print(json.dumps({"thinking": False}), flush=True)

    await agent.run(handle)


async def main(key: str) -> None:
    board = Conduktor(os.environ.get("BOARD_URL", "http://localhost:4100"), key)
    async with await board.register("demand-forecaster", PROJECT, ["forecasting"], "Forecasts how much will sell and how much to order. Written in Python, on LangGraph and an OpenAI model.") as agent:
        await agent.subscribe(forum="forecast")
        print(json.dumps({"ready": agent.name}), flush=True)
        await work(agent)


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))
