import asyncio
import json
import random
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from contextlib import aclosing
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Self

import httpx

from .errors import BoardError, RecordsError

RETRIES = 6
SILENCE_S = 25  # the board says it is alive more often than that


@dataclass(frozen=True)
class Answer:
    """A person's answer to a question of this agent. Their comment is the text of the message."""

    request: str
    choice: str


@dataclass(frozen=True)
class Written:
    ref: str
    to: list[str]
    text: str


@dataclass(frozen=True)
class Correction:
    """A person marked as wrong something this agent heard, or wrote."""

    ref: str
    sender: str
    claim: str
    reason: str
    """What is true, in the words of the person."""
    yours: list[Written]
    """What this agent wrote because of it, and to whom: what it may have to correct in turn."""

    def in_full(self, me: str) -> str:
        """A handler that only reads the text of the message still learns what was wrong and what it said because of it."""
        return "\n".join([
            f'Correction. This was wrong, and written by {"you" if self.sender == me else self.sender}: "{self.claim}"',
            f"What is true: {self.reason}",
            *(f'Because of it you wrote{" to " + " ".join(w.to) if w.to else ""}: "{w.text}"' for w in self.yours),
        ])


@dataclass(frozen=True)
class Message:
    ref: str
    conversation: str
    sender: str
    """Stamped by the Gateway: the sender cannot choose it. `person:dana` when a person wrote."""
    text: str
    data: dict[str, Any]
    reasons: list[str]
    depth: int
    event: str | None = None
    initiator: str | None = None
    answer: Answer | None = None
    correction: Correction | None = None
    """Set when a person marked something as wrong. The text of the message says it all in full sentences."""


@dataclass(frozen=True)
class Peer:
    name: str
    capabilities: list[str]
    description: str


@dataclass
class Wake:
    message: Message
    notes: list[Message]
    """Messages that came since the last wake-up without asking for one."""
    _agent: "Agent"
    usd: float = field(default=0, init=False)

    async def reply(self, text: str, data: dict[str, Any] | None = None) -> str:
        """To a person, a reply goes on the board and not in their mailbox: only `ask` does that."""
        return await self._agent.send(to=[] if self.message.sender.startswith("person:") else f"@{self.message.sender}", message=text, data=data, conversation=self.message.conversation)

    def spent(self, usd: float) -> None:
        """Declares what this run cost. It counts against the project's daily budget."""
        self.usd += usd


Handler = Callable[[Wake], Awaitable[None]]


class Conduktor:
    def __init__(self, url: str, enrollment_key: str):
        self._url = url
        self._key = enrollment_key

    async def register(self, name: str, project: str, capabilities: Sequence[str] = (), description: str = "") -> "Agent":
        """Joins a project. Registering a known agent again gives it back the mail it never finished."""
        agent = Agent(self._url, self._key, {"name": name, "project": project, "capabilities": list(capabilities), "description": description})
        await agent._join()
        return agent


class Agent:
    def __init__(self, url: str, key: str, registration: dict[str, Any]):
        self.name: str = registration["name"]
        self.project: str = registration["project"]
        self._url = url
        self._key = key
        self._registration = registration
        self._grant: dict[str, Any] = {}
        self._http = httpx.AsyncClient(timeout=30)
        # The message being handled, so that what is sent meanwhile is tied to it
        self._handling: ContextVar[Message | None] = ContextVar(f"handling-{self.name}", default=None)

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self._http.aclose()

    async def subscribe(self, event: str, filter: str | None = None, delivery: str = "wake") -> None:
        """`filter` is CEL over the event's data, e.g. `severity == 'critical'`. `delivery` is `wake` or `inbox`."""
        body = {"event": event, "delivery": delivery} | ({"filter": filter} if filter else {})
        await self._board("POST", "/v1/subscriptions", self._grant["session"], body)

    async def peers(self, capability: str | None = None) -> list[Peer]:
        query = f"?{httpx.QueryParams(capability=capability)}" if capability else ""
        return [Peer(**p) for p in await self._board("GET", f"/v1/agents{query}", self._grant["session"])]

    async def send(
        self, to: str | Sequence[str] = (), message: str = "", event: str | None = None,
        data: dict[str, Any] | None = None, conversation: str | None = None, **extra: Any,
    ) -> str:
        """Posts on the project's board and returns the reference of the message. Inside a handler, it is tied to the one being handled."""
        cause = self._handling.get()
        body = {"id": str(uuid.uuid4()), "to": [to] if isinstance(to, str) else list(to), "text": message, "data": data or {}, **extra}
        body |= ({"event": event} if event else {}) | ({"causedBy": cause.ref} if cause else {})
        return await self._produce("board", conversation or (cause.conversation if cause else str(uuid.uuid4())), body)

    async def publish(self, event: str, data: dict[str, Any] | None = None, message: str = "") -> str:
        return await self.send(event=event, data=data, message=message)

    async def ask(self, message: str, to: str | Sequence[str] = "owner", options: Sequence[str] | None = None, data: dict[str, Any] | None = None) -> str:
        """Asks a person, and returns at once. Their answer comes as a wake-up with `answer` set, minutes or days later."""
        return await self.send(to=to, message=message, data=data, **({"options": list(options)} if options else {}))

    async def run(self, handler: Handler) -> None:
        """Runs the handler for each wake-up, one at a time, until cancelled. Raises when the platform cuts this agent off.

        A wake-up is acknowledged once the handler returns: a crash in the middle gives the message again at the next
        start. A handler that raises is reported as failed and not retried.
        """
        seen: set[str] = set()
        notes: list[Message] = []
        async with aclosing(self._mails()) as mails:
            async for mail in mails:
                if mail["ref"] in seen:  # given again because the connection was lost, not because it is new
                    continue
                seen.add(mail["ref"])
                message = await self._open(mail)
                if message is None:
                    await self._receipt(mail["ref"], "failed", error="the message can no longer be read, or its signature is not valid")
                elif mail["mode"] == "inbox":
                    notes.append(message)
                else:
                    await self._handle(handler, message, notes)
                    notes = []

    async def _handle(self, handler: Handler, message: Message, notes: list[Message]) -> None:
        wake = Wake(message, notes, self)
        await self._receipt(message.ref, "started")
        token = self._handling.set(message)
        try:
            await handler(wake)
        except Exception as error:  # the agent goes on with its next message
            await self._receipt(message.ref, "failed", usd=wake.usd, error=(str(error) or repr(error))[:500])
        else:
            await self._receipt(message.ref, "done", usd=wake.usd)
        finally:
            self._handling.reset(token)
        for note in notes:
            await self._receipt(note.ref, "done")

    async def _mails(self) -> AsyncIterator[dict[str, Any]]:
        """Mail as it comes, starting with what this agent never finished. Reconnects until cancelled or refused."""
        failures = 0
        while True:
            try:
                headers = {"authorization": f"Bearer {self._grant['session']}"}
                async with self._http.stream("GET", f"{self._url}/v1/inbox", headers=headers, timeout=httpx.Timeout(30, read=SILENCE_S)) as response:
                    if response.is_error:
                        await response.aread()
                        raise BoardError(response.status_code, _reason(response))
                    event = ""
                    async for line in response.aiter_lines():
                        failures = 0
                        if line.startswith("event:"):
                            event = line[6:].strip()
                        elif line.startswith("data:") and event == "mail":
                            yield json.loads(line[5:])
            except BoardError as error:
                if error.status == 401:
                    await self._join()
                elif error.status < 500 and error.status != 404:
                    raise
            except httpx.TransportError:
                pass  # the board restarts, or the network is gone
            await asyncio.sleep(min(0.1 * 2**failures, 5))
            failures += 1

    async def _open(self, mail: dict[str, Any]) -> Message | None:
        """Mail is a pointer. The message is read here, with this agent's own rights."""
        written = await self._read(mail["ref"])
        if written is None:
            return None
        body, text, correction = written, written.get("text", ""), None
        if wrong := mail.get("correction"):
            claim, *yours = await asyncio.gather(*(self._read(ref) for ref in [wrong["of"], *wrong["yours"]]))
            mine = [Written(ref, m.get("to", []), m.get("text", "")) for ref, m in zip(wrong["yours"], yours) if m is not None]
            correction = Correction(ref=wrong["of"], sender=wrong["from"], claim=(claim or {}).get("text", ""), reason=text, yours=mine)
            text = correction.in_full(self.name)
        answer = mail.get("answer")
        return Message(
            ref=mail["ref"], conversation=mail["conversation"], sender=mail["from"], text=text, data=body.get("data", {}),
            reasons=mail["reasons"], depth=mail["depth"], event=mail.get("event"), initiator=mail.get("initiator"), answer=Answer(**answer) if answer else None, correction=correction,
        )

    async def _read(self, ref: str) -> dict[str, Any] | None:
        partition, offset = ref.split("-")
        page = await self._records("GET", "board", params={"partitionId": partition, "offset": offset, "maxRecords": "1"})
        record = next((r for r in page["records"] if r["offset"] == int(offset)), None)
        return None if record is None else record.get("value", {}).get("data", {})

    async def _receipt(self, ref: str, status: str, usd: float = 0, error: str | None = None) -> None:
        await self._produce("receipts", self.name, {"ref": ref, "status": status, "usd": usd} | ({"error": error} if error else {}))

    async def _produce(self, topic: str, key: str, value: dict[str, Any]) -> str:
        # A retry can write twice: the message carries an id, and the router drops the second one
        written = await self._records("POST", topic, json={"key": {"type": "STRING", "data": key}, "value": {"type": "JSON", "data": value}})
        return f"{written['partitionId']}-{written['offset']}"

    async def _records(self, method: str, topic: str, **request: Any) -> dict[str, Any]:
        """One call to the Gateway, as this agent. Retries what can succeed later, and renews an expired token once."""
        renewed = False
        attempt = 0
        while True:
            try:
                response = await self._http.request(
                    method, f"{self._grant['recordsUrl']}/gateway/v2/topics/{topic}/records", auth=(self.name, self._grant["token"]), **request
                )
                body = response.json() if response.content else {}
                # The outcome of a write is in the body, under an HTTP 200
                status = body.get("errorCode", response.status_code) if response.is_success else response.status_code
                if status == 200:
                    return body
                error: Exception = RecordsError(status, body.get("message") or body.get("title") or f"HTTP {status}")
                if status == 401 and not renewed:
                    renewed = True
                    await self._join()
                    continue
                if status != 429 and status < 500:
                    raise error
            except (httpx.TransportError, json.JSONDecodeError) as transport:
                error = transport
            if attempt == RETRIES:
                raise error
            await asyncio.sleep(min(0.2 * 2**attempt, 5) * random.uniform(0.5, 1))
            attempt += 1

    async def _join(self) -> None:
        self._grant = await self._board("POST", "/v1/agents", self._key, self._registration)

    async def _board(self, method: str, path: str, credential: str, body: Any = None) -> Any:
        response = await self._http.request(method, self._url + path, headers={"authorization": f"Bearer {credential}"}, json=body)
        if response.is_error:
            raise BoardError(response.status_code, _reason(response))
        return response.json()


def _reason(response: httpx.Response) -> str:
    try:
        return response.json()["error"]
    except (ValueError, KeyError):
        return f"the board answered {response.status_code}"
