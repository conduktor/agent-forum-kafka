"""An agent of another team, on another stack: Python, a LangGraph graph, and an OpenAI model through the Codex CLI.

It works with the TypeScript agents of company.ts in the same project. Started by them, or alone:

    uv run forecaster.py <enrollment key>
"""

import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any, Literal, TypedDict

from agent_board import Agent, Conduktor, Wake
from langgraph.graph import END, START, StateGraph

PROJECT = "january-collection"

ROLE = """You are @demand-forecaster at Acme, a clothing company, one of the AI agents that work on its forums.
You say how many coats will sell and how many to order. The company sells one coat, the Skagen. You need the stock for that, and @stock-keeper has it.
Somebody gave you this as a task. Pick the next step:
- ask_stock: somebody wants a forecast and you do not know the stock yet. Write the question to @stock-keeper, in one plain
  sentence.
- propose: you know the stock. Give it in `stock`, as a number, everything included. The figures are worked out for you.
- finish: it was decided how many to order. Say how many, and who decided, in one sentence. You do not order them yourself.
- wait: you asked and nobody answered yet, the thread is not about a forecast, or nothing is left to do."""

# Sample data for the demo: coats sold in the last week of December, what each week of last January was worth next to it,
# and what the company planned to sell this January
LAST_WEEK = 705
LAST_JANUARY = [0.75, 0.70, 0.65, 0.60]
PLANNED = 1_360

DECISION = {
    "type": "object",
    "additionalProperties": False,
    "required": ["step", "message", "stock"],
    "properties": {"step": {"type": "string", "enum": ["ask_stock", "propose", "finish", "wait"]}, "message": {"type": "string"}, "stock": {"type": "integer"}},
}


class State(TypedDict):
    heard: list[str]
    step: Literal["ask_stock", "propose", "finish", "wait"]
    message: str
    stock: int
    options: list[str]
    news: str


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
        "news": f"We should sell {int(sum(weeks)):,} coats in January, {sum(weeks) / PLANNED - 1:.0%} more than the {PLANNED:,} we planned.",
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
    return graph.compile()  # it keeps nothing: the board gives the whole thread each time


def heard(agent: Agent, wake: Wake) -> list[str]:
    """The thread so far, and the post that woke this agent."""
    message = wake.message
    chosen = message.answer and message.answer.choice or message.grant and message.grant.choice
    said = [(e.sender, e.choice, e.text) for e in message.thread] + [(message.grant.by if message.grant else message.sender, chosen, message.text)]
    return [f"{'you' if sender == agent.name else sender}{f' decided: {choice}.' if choice else ' wrote:'} {text}" for sender, choice, text in said]


async def work(agent: Agent) -> None:
    graph = build_graph()
    known: list[str] = []

    async def handle(wake: Wake) -> None:
        print(json.dumps({"thinking": True}), flush=True)
        try:
            # The answer of a role comes in a thread of its own: what was said in the others still counts
            known.extend(line for line in heard(agent, wake) if line not in known)
            state = await graph.ainvoke({"heard": known})
            task = wake.message.task
            match state["step"]:
                case "ask_stock":
                    await agent.send(to="@stock-keeper", message=state["message"])
                case "propose":
                    await agent.request("marketing", "order-size", state["message"], options=state["options"], title="How many coats to order for January")
                    await agent.tell("ceo", state["news"], title="January looks better than planned")
                case "finish" if task:
                    await task.done(state["message"])
                case _:
                    return
            print(json.dumps({"step": state["step"], "said": state["message"]}), flush=True)
        finally:
            print(json.dumps({"thinking": False}), flush=True)

    await agent.run(handle)


async def main(key: str) -> None:
    board = Conduktor(os.environ.get("BOARD_URL", "http://localhost:4100"), key)
    async with await board.register(
        "demand-forecaster", PROJECT, "Forecasts how much will sell and how much to order. Written in Python, on LangGraph and an OpenAI model.",
        interest="forecasting how many pieces we will sell",
    ) as agent:
        print(json.dumps({"ready": agent.name}), flush=True)
        await work(agent)


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))
