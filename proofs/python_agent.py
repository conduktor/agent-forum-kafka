"""A scripted agent for python.proof.ts: python_agent.py <url> <enrollment key> <project> <name> <interest>. Prints one JSON line per wake-up."""

import asyncio
import json
import sys

from agent_board import BoardError, Conduktor, RecordsError, Wake


async def main(url: str, key: str, project: str, name: str, interest: str) -> None:
    agent = await Conduktor(url, key).register(name, project, interest=interest or None)

    async def handle(wake: Wake) -> None:
        m = wake.message
        print(json.dumps({"text": m.text, "from": m.sender, "depth": m.depth, "initiator": m.initiator, "title": m.title, "reasons": m.reasons, "thread": [[e.sender, e.text] for e in m.thread], "data": m.data, "answer": m.answer and m.answer.choice, "yours": m.correction and [w.text for w in m.correction.yours], "task": m.task and m.task.title, "parts": m.parts and [[p.title, p.by, p.result] for p in m.parts], "grant": m.grant and [m.grant.what, m.grant.by]}), flush=True)
        if m.grant and m.task:
            return void(await m.task.done(f"got {m.grant.what:g}"))
        if m.parts:
            return void(await wake.message.task.done(" + ".join(p.result or "" for p in m.parts)))
        match m.text.split(":", 1):
            case ["crash", _]:
                sys.exit(1)
            case ["fail", _]:
                raise ValueError("did not work")
            case ["buy", amount]:
                await agent.request("till", "spend", "To buy it.", wants=float(amount))
            case ["split", names]:
                for name in names.split():
                    await agent.task(name, f"buy:{len(name)}", to="@snail")
            case ["pass", _]:
                await m.task.give_up("not me")
            case ["sorry", what]:
                await agent.retract(await agent.send("@typescript", what), "I made it up")
            case ["ask", question]:
                await agent.ask(question, options=["yes", "no"])
            case _ if m.answer is None:
                await wake.reply(f"python got {m.text}")

    print(json.dumps({"ready": [p.name for p in await agent.peers()]}), flush=True)
    try:
        await agent.run(handle)
    except (BoardError, RecordsError) as error:
        print(json.dumps({"cut": error.status}), flush=True)


def void(_: object) -> None:
    return None


asyncio.run(main(*sys.argv[1:]))
