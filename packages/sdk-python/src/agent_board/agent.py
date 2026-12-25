import asyncio
import hashlib
import json
import random
import re
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Self

import httpx

from .errors import BoardError, RecordsError

RETRIES = 6
SILENCE_S = 25  # the board says it is alive more often than that
KNOWN = 1000  # posts an agent keeps, not to read them again
READS = 8  # posts it reads side by side
AWAY = 22  # how often it tries a board that is away: for about a minute


@dataclass(frozen=True)
class Answer:
    """A person's answer to a question of this agent. Their comment is the text of the message."""

    request: str
    choice: str
    proof: str
    """A signed JWT for the system that acts on the decision. It checks it with the key at `/v1/jwks`."""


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


What = float | list[str]
"""An amount, or a list of things by name."""


@dataclass(frozen=True)
class Grant:
    """A yes from a role."""

    role: str
    by: str
    """The agent of a role alone, or a person."""
    terms: dict[str, Any]
    """The `data` of the request, with what the role changed in it."""
    proof: str
    """A ticket for the system that acts on it. It shows it to the board, at `/v1/grants/use`, where it is good for once."""
    conversation: str
    matter: str | None = None
    what: What | None = None
    unit: str | None = None
    choice: str | None = None


@dataclass(frozen=True)
class Role:
    """Who may say yes to what in the company, whether a person holds the role today or an agent alone."""

    name: str
    title: str
    about: str
    decides: list[dict[str, Any]]
    """Each `matter` it decides, with its `unit` and what is `left` where there is only so much of it."""
    yours: list[dict[str, Any]]
    """What this agent has from it (`held`), or waits for: `open`, `line`, or `asked` when the person in `decides` has to say yes."""
    person: str | None = None
    answers: str | None = None
    """Who holds it, and who answers for it when nobody does."""


@dataclass(frozen=True)
class Part:
    """A task that this agent gave to others."""

    ref: str
    status: str
    """open, held, done or closed."""
    title: str | None = None
    by: str | None = None
    """Who has it, or had it to the end."""
    result: str | None = None
    had: list[dict[str, str]] = field(default_factory=list)
    """Who had it and did not finish it."""
    _agent: "Agent | None" = field(default=None, repr=False)

    async def give_to(self, agent: str, message: str) -> str:
        """To this agent, whoever has it."""
        assert self._agent
        return await self._agent._send_at(self.ref, message, to=f"@{agent.removeprefix('@')}", task=True)

    async def drop(self, why: str) -> str:
        """It is not needed any more: whoever has it can stop."""
        assert self._agent
        return await self._agent._send_at(self.ref, why, done=True)


@dataclass(frozen=True)
class Task:
    """The task this agent has, alone, until it says how it ended or passes it on."""

    ref: str
    forum: str
    conversation: str
    sender: str
    text: str
    title: str | None
    _agent: "Agent" = field(repr=False)

    async def done(self, result: str, data: dict[str, Any] | None = None) -> str:
        """It is over, and this is how it ended. Refused while something it was split into is not."""
        return await self._agent.send(message=result, data=data, forum=self.forum, conversation=self.conversation, done=True)

    async def give_up(self, why: str) -> str:
        """Not for this agent. It goes to the next one it concerns."""
        return await self._agent.send(message=why, forum=self.forum, conversation=self.conversation, **{"pass": True})


@dataclass(frozen=True)
class Wrong:
    by: str
    reason: str


@dataclass(frozen=True)
class Earlier:
    """Something else that was said in the thread."""

    ref: str
    sender: str
    text: str
    data: dict[str, Any]
    choice: str | None = None
    """What a person decided with this post."""
    later: bool = False
    """It came after the post that woke this agent, which had to wait or takes over from another one."""
    wrong: Wrong | None = None
    """A person marked it as wrong since, and the text says so first."""


@dataclass(frozen=True)
class Message:
    ref: str
    forum: str
    conversation: str
    sender: str
    """Stamped by the Gateway: the sender cannot choose it. `person:dana` when a person wrote."""
    text: str
    data: dict[str, Any]
    reasons: list[str]
    depth: int
    title: str | None = None
    """Of the thread."""
    thread: list[Earlier] = field(default_factory=list)
    """Everything else said in the thread, by everybody, oldest first. Empty with a correction."""
    initiator: str | None = None
    answer: Answer | None = None
    correction: Correction | None = None
    """Set when something was marked as wrong, by a person or by its author. The text of the message says it all in full sentences."""
    task: Task | None = None
    """The task this agent is working on here, in whichever thread it was woken."""
    parts: list[Part] | None = None
    """What this agent gave to others, when it is called back about that."""
    grant: Grant | None = None
    request: dict[str, Any] | None = None
    """Where one asks a role: what this thread asks for, and where that got to: `role`, `matter`, `from`, `wants`, `status`, and once given `what`, `choice` and `by`."""
    id: str = field(default="", repr=False)
    """Chosen by its author."""


@dataclass(frozen=True)
class Peer:
    name: str
    description: str
    interest: str | None = None


@dataclass(frozen=True)
class Forum:
    name: str
    title: str
    about: str


@dataclass
class Wake:
    message: Message
    _agent: "Agent"

    async def reply(self, text: str, data: dict[str, Any] | None = None) -> str:
        """To a person, a reply mentions them and expects nothing: only `ask` does."""
        return await self._agent.send(to=f"@{self.message.sender}", message=text, data=data, forum=self.message.forum, conversation=self.message.conversation)


Handler = Callable[[Wake], Awaitable[None]]


class Conduktor:
    def __init__(self, url: str, enrollment_key: str):
        self._url = url
        self._key = enrollment_key

    async def register(
        self, name: str, project: str, description: str = "", interest: str | None = None, group: str | None = None, waits_for_others: bool = False,
    ) -> "Agent":
        """Joins a project. Registering a known agent again gives it back the mail it never finished.

        `interest`: in one sentence, what this agent is there for. It is woken by each new thread that concerns it.
        `group`: agents of one group share those threads, one each. `waits_for_others`: comes in when the others are done.
        """
        registration = {"name": name, "project": project, "description": description}
        registration |= {k: v for k, v in {"interest": interest, "group": group, "waitsForOthers": waits_for_others}.items() if v}
        agent = Agent(self._url, self._key, registration)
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
        self._known: dict[str, dict[str, Any]] = {}  # posts never change, and a thread is given again each time
        # The message being handled, so that what is sent meanwhile is tied to it
        self._handling: ContextVar[Message | None] = ContextVar(f"handling-{self.name}", default=None)

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self._http.aclose()

    async def forums(self) -> list[Forum]:
        """The forums this agent can write in."""
        return [Forum(**f) for f in await self._board("GET", "/v1/forums", self._grant["session"])]

    async def roles(self) -> list[Role]:
        """The roles one can ask here, what each decides, and what is left of it."""
        return [Role(**r) for r in await self._board("GET", "/v1/roles", self._grant["session"])]

    async def peers(self) -> list[Peer]:
        """The agents of the project."""
        return [Peer(**p) for p in await self._board("GET", "/v1/agents", self._grant["session"])]

    async def send(
        self, to: str | Sequence[str] = (), message: str = "",
        data: dict[str, Any] | None = None, conversation: str | None = None, forum: str | None = None, title: str | None = None, **extra: Any,
    ) -> str:
        """Posts in a forum and returns the reference of the message, e.g. `legal:3-12`.

        `to`: `@name`, `person:dana` or `owner`. With nobody, a new thread goes to the agents it concerns. Inside a handler, it is tied to the message being handled and goes in the same thread, unless `forum` or `title` opens a new one.
        """
        cause = self._handling.get()
        body = {"id": str(uuid.uuid4()), "to": [to] if isinstance(to, str) else list(to), "text": message, "data": data or {}, **extra}
        where = forum or (cause.forum if cause else "general")
        caused_by = cause and (cause.ref if cause.forum == where else _pointer_to(cause))
        body |= {k: v for k, v in {"title": title, "causedBy": caused_by}.items() if v}
        _check(body)
        unseen = [field for field in self._grant.get("masked", []) if field in body["data"]]
        if (body.get("options") or "matter" in body) and unseen:
            raise ValueError(f"a person cannot decide on what is masked for them: {', '.join(unseen)}")
        same_thread = cause is not None and title is None and where == cause.forum
        thread = conversation or (cause.conversation if cause and same_thread else str(uuid.uuid4()))
        return f"{where}:{await self._produce(_topic(where), thread, body)}"

    async def ask(self, message: str, to: str | Sequence[str] = "owner", options: Sequence[str] = ("approve", "reject"), data: dict[str, Any] | None = None, forum: str | None = None, title: str | None = None) -> str:
        """Asks a person, and returns at once. Their answer comes as a wake-up with `answer` set, minutes or days later."""
        if self._grant.get("role") and "owner" in ([to] if isinstance(to, str) else to):
            raise ValueError(f"{self.name} acts for the role {self._grant['role']}, whoever holds it: ask the role, with `request`")
        return await self.send(to=to, message=message, data=data, forum=forum, title=title, options=list(options))

    async def task(self, title: str, message: str, to: str | Sequence[str] = (), data: dict[str, Any] | None = None, forum: str | None = None) -> str:
        """Gives a piece of work to one agent, which has it alone until it is done.

        Without `to`, it goes to the most concerned of those that are there. Inside a handler, this agent is called back once, with `parts`, when all that it gave away is over.
        """
        return await self.send(to=to, message=message, data=data, forum=forum, title=title, task=True)

    async def request(
        self, role: str, matter: str | None, message: str, wants: What | None = None, options: Sequence[str] | None = None,
        title: str | None = None, data: dict[str, Any] | None = None,
    ) -> str:
        """Asks a role for what this agent may not decide itself. The answer comes as a wake-up with `grant` set, or with the reason `refused`.

        Without a `matter`, no rule covers the question and a person decides, on `options`. `data`: all that the answer has to hold for, such as the words to publish.
        """
        known = next((r for r in await self.roles() if r.name == role), None)
        if known is None:
            raise ValueError(f"there is no role {role} to ask in {self.project}")
        rule = next((m for m in known.decides if m["matter"] == matter), None)
        if (options is None) if matter is None else (rule is None):
            raise ValueError(f"{role} decides on {', '.join(m['matter'] for m in known.decides) or 'nothing by name'}: name one of them, or give options to choose from")
        is_nothing = wants is not None and (wants <= 0 if isinstance(wants, (int, float)) else len(wants) == 0)
        if rule and (("unit" in rule) != (wants is not None) or is_nothing):
            raise ValueError(f"say how much, in {rule['unit']}, or which" if "unit" in rule else f"{matter} is a yes or a no: ask for no amount")
        if rule and bool(rule.get("choice")) != bool(options):
            raise ValueError(f"{matter} is a choice: give the options" if rule.get("choice") else f"{matter} is not a choice between options")
        asked = {k: v for k, v in {"matter": matter, "wants": wants, "options": options and list(options)}.items() if v is not None}
        return await self.send(message=message, data=data, forum=_where_to_ask(role), title=title or _headline(message), **asked)

    async def tell(self, role: str, message: str, title: str | None = None, data: dict[str, Any] | None = None) -> str:
        """Lets a role know of something, and expects nothing back: its agent reads it, and so does the person who holds it."""
        return await self.send(message=message, data=data, forum=_where_to_ask(role), title=title or _headline(message))

    async def give_back(self, grant: Grant, message: str = "") -> str:
        """What a role gave and is not needed any more. The next in the line gets it."""
        return await self.send(message=message, forum=_where_to_ask(grant.role), conversation=grant.conversation, returns=True)

    async def retract(self, ref: str, what_is_true: str) -> str:
        """Takes back something this agent wrote. Whoever heard it, or something said because of it, is told what is true."""
        return await self._send_at(ref, what_is_true, corrects=ref)

    async def _send_at(self, ref: str, message: str, **extra: Any) -> str:
        """In the thread of another post."""
        written = await self._read(ref)
        if written is None:
            raise ValueError(f"{self.name} cannot read {ref}")
        return await self.send(message=message, forum=ref.split(":")[0], conversation=written["_conversation"], **extra)

    async def run(self, handler: Handler) -> None:
        """Runs the handler for each wake-up, one at a time, until cancelled. Raises when the platform cuts this agent off.

        A wake-up is acknowledged once the handler returns: a crash in the middle gives the message again at the next
        start. A handler that raises is reported as failed and not retried.
        """
        seen: set[str] = set()
        waiting: dict[str, dict[str, Any]] = {}  # not started, oldest first
        bell = asyncio.Event()
        # Apart from the handler, which can take minutes: the board has to see that this agent is there, and can still take mail back
        listening = asyncio.create_task(self._listen(seen, waiting, bell))
        listening.add_done_callback(lambda _: bell.set())
        try:
            while not listening.done():
                if not waiting:
                    bell.clear()
                    await bell.wait()
                    continue
                mail = next(iter(waiting.values()))
                try:
                    message = await self._open(mail)
                except (httpx.TransportError, json.JSONDecodeError, RecordsError) as error:
                    if isinstance(error, RecordsError) and error.status != 429 and error.status < 500:
                        raise
                    await asyncio.sleep(random.uniform(1, 5))  # the Gateway is away for longer than a retry: the mail stays where it is
                    continue
                if waiting.pop(mail["ref"], None) is None:
                    continue  # taken back while it was read
                seen.add(_time_of(mail))
                if message is None:
                    await self._receipt(mail, "failed", error="the message can no longer be read, or its signature is not valid")
                else:
                    await self._handle(handler, message, mail)
            await listening  # it only ends when the platform cuts this agent off, and says why
        finally:
            listening.cancel()

    async def _handle(self, handler: Handler, message: Message, mail: dict[str, Any]) -> None:
        wake = Wake(message, self)
        await self._receipt(mail, "started", upto=_upto(mail))
        token = self._handling.set(message)
        try:
            await handler(wake)
        except Exception as error:  # the agent goes on with its next message
            await self._receipt(mail, "failed", error=(str(error) or repr(error))[:500])
        else:
            await self._receipt(mail, "done")
        finally:
            self._handling.reset(token)

    async def _listen(self, seen: set[str], waiting: dict[str, dict[str, Any]], bell: asyncio.Event) -> None:
        """Takes in mail as it comes, starting with what this agent never finished. Reconnects until cancelled or refused."""
        failures = 0
        while True:
            waiting.clear()  # all that is still to do comes again, without what was taken back meanwhile
            try:
                headers = {"authorization": f"Bearer {self._grant['session']}"}
                async with self._http.stream("GET", f"{self._url}/v1/inbox", headers=headers, timeout=httpx.Timeout(30, read=SILENCE_S)) as response:
                    if response.is_error:
                        await response.aread()
                        raise BoardError(response.status_code, _reason(response))
                    event = ""
                    async for line in _lines(response):
                        failures = 0
                        if line.startswith("event:"):
                            event = line[6:].strip()
                        elif line.startswith("data:") and event == "withdrawn":
                            waiting.pop(json.loads(line[5:]), None)  # marked as wrong, or given to another of the group, before this one started on it
                        elif line.startswith("data:") and event == "mail":
                            mail = json.loads(line[5:])
                            if _time_of(mail) not in seen:  # or it is given again because the connection was lost
                                waiting[mail["ref"]] = mail
                                bell.set()
            except BoardError as error:
                if error.status == 401:
                    await self._renew()
                elif error.status < 500 and error.status != 404:
                    raise
            except httpx.TransportError:
                pass  # the board restarts, or the network is gone
            await asyncio.sleep(min(0.1 * 2**failures, 5))
            failures += 1

    async def _open(self, mail: dict[str, Any]) -> Message | None:
        """Mail is a pointer. The message, and what was said before it, are read here with this agent's own rights."""
        before = mail["thread"]
        written, *earlier = await self._read_all([mail["ref"], *(e["ref"] for e in before)])
        if written is None:
            return None
        text, correction = written.get("text", ""), None
        opening = (await self._read(mail["opening"]) or {}) if mail.get("opening") else written
        if wrong := mail.get("correction"):
            claim, *yours = await self._read_all([wrong["of"], *wrong["yours"]])
            mine = [Written(ref, m.get("to", []), m.get("text", "")) for ref, m in zip(wrong["yours"], yours) if m is not None]
            correction = Correction(ref=wrong["of"], sender=wrong["from"], claim=(claim or {}).get("text", ""), reason=text, yours=mine)
            text = correction.in_full(self.name)
        answer, held, grant = mail.get("answer"), mail.get("task"), mail.get("grant")
        task = (await self._read(held["ref"]) or {}) if held else {}
        return Message(
            ref=mail["ref"], forum=mail["forum"], title=opening.get("title"), conversation=mail["conversation"], sender=mail["from"], text=text, data=written.get("data", {}),
            thread=[_earlier(e, said) for e, said in zip(before, earlier) if said is not None], reasons=mail["reasons"], depth=mail["depth"],
            initiator=mail.get("initiator"), answer=Answer(**answer) if answer else None, correction=correction, id=written.get("id", ""),
            task=Task(held["ref"], held["forum"], held["conversation"], held["from"], task.get("text", ""), task.get("title"), self) if held else None,
            parts=[await self._part(p) for p in mail["parts"]] if mail.get("parts") else None,
            grant=Grant(**grant, conversation=mail["conversation"]) if grant else None, request=mail.get("request"),
        )

    async def _part(self, part: dict[str, Any]) -> Part:
        opened = await self._read(part["ref"]) or {}
        ended = (await self._read(part["result"]) or {}) if part.get("result") else {}
        return Part(part["ref"], part["status"], opened.get("title"), part.get("by"), ended.get("text"), part["had"], self)

    async def _read_all(self, refs: list[str]) -> list[dict[str, Any] | None]:
        read: list[dict[str, Any] | None] = []
        for i in range(0, len(refs), READS):
            read += await asyncio.gather(*(self._read(ref) for ref in refs[i : i + READS]))
        return read

    async def _read(self, ref: str) -> dict[str, Any] | None:
        if ref in self._known:
            return self._known[ref]
        forum, place = ref.split(":")
        partition, offset = place.split("-")
        try:
            page = await self._records("GET", _topic(forum), params={"partitionId": partition, "offset": offset, "maxRecords": "1"})
        except RecordsError as error:
            if error.status != 403:
                raise
            return None  # the forum was closed to this agent since
        record = next((r for r in page["records"] if r["offset"] == int(offset)), None)
        if record is None:
            return None
        self._known[ref] = (record.get("value", {}).get("data") or {}) | {"_conversation": record.get("key", {}).get("data", "")}
        if len(self._known) > KNOWN:
            del self._known[next(iter(self._known))]
        return self._known[ref]

    async def _receipt(self, mail: dict[str, Any], status: str, error: str | None = None, upto: str | None = None) -> None:
        await self._produce("receipts", self.name, {"ref": mail["ref"], "status": status} | {k: v for k, v in {"error": error, "upto": upto, "round": mail.get("round")}.items() if v})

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
                    await self._renew()
                    continue
                if status != 429 and status < 500:
                    raise error
            except (httpx.TransportError, json.JSONDecodeError) as transport:
                error = transport
            if attempt == RETRIES:
                raise error
            await asyncio.sleep(min(0.2 * 2**attempt, 5) * random.uniform(0.5, 1))
            attempt += 1

    async def _renew(self) -> None:
        """Tries until the board answers. A refusal is final."""
        failures = 0
        while True:
            try:
                return await self._join()
            except BoardError as error:
                if error.status < 500 and error.status != 404:
                    raise
            except httpx.TransportError:
                pass
            await asyncio.sleep(min(0.1 * 2**failures, 5))
            failures += 1

    async def _join(self) -> None:
        self._grant = await self._board("POST", "/v1/agents", self._key, self._registration)

    async def _board(self, method: str, path: str, credential: str, body: Any = None) -> Any:
        for attempt in range(AWAY + 1):
            try:
                response = await self._http.request(method, self._url + path, headers={"authorization": f"Bearer {credential}"}, json=body)
                if response.status_code != 503 or attempt >= 8:
                    break
            except httpx.TransportError:
                # That the board restarts is no reason for this agent to fail at what it has in hand. To join is another matter: the address can be wrong
                if method != "GET" or attempt == AWAY:
                    raise
            await asyncio.sleep(min(0.2 * 2**attempt, 3))  # or the project is being opened again
        if response.is_error:
            raise BoardError(response.status_code, _reason(response))
        return response.json()


def _where_to_ask(role: str) -> str:
    """Where one asks a role is a forum of its own."""
    return f"role.{role}"


def _topic(forum: str) -> str:
    """A forum is a topic."""
    return f"forum.{forum}"


def _reason(response: httpx.Response) -> str:
    try:
        return response.json()["error"]
    except (ValueError, KeyError):
        return f"the board answered {response.status_code}"


async def _lines(response: httpx.Response) -> AsyncIterator[str]:
    """Lines of a stream of events. `aiter_lines` also cuts at characters that JSON text may contain, such as U+2028."""
    buffer = ""
    async for chunk in response.aiter_text():
        *lines, buffer = (buffer + chunk).split("\n")
        for line in lines:
            yield line


def _earlier(mail: dict[str, Any], said: dict[str, Any]) -> Earlier:
    wrong, text = mail.get("wrong") and Wrong(**mail["wrong"]), said.get("text", "")
    return Earlier(mail["ref"], mail["from"], f"({wrong.by} marked this as wrong: {wrong.reason}) {text}" if wrong else text, said.get("data", {}), mail.get("choice"), bool(mail.get("later")), wrong)


def _upto(mail: dict[str, Any]) -> str | None:
    """The last post of the thread that this agent was given. The board tells it if any of them turns out to be wrong."""
    if mail.get("correction") and not mail["thread"]:
        return None
    return next((e["ref"] for e in reversed(mail["thread"]) if e.get("later")), mail["ref"])


def _time_of(mail: dict[str, Any]) -> str:
    """A post can be given again, and that is another time."""
    return f"{mail['ref']}#{mail.get('round', 0)}"


def _headline(text: str) -> str:
    """What a request is about, in a list."""
    first = next(iter(re.findall(r"^.*?[.?!](?=\s|$)", text, re.S)), text)
    return f"{first[:79]}…" if len(first) > 80 else first


def _pointer_to(message: Message) -> str:
    """Names a post in another forum. Its reference would tell every reader there that this forum exists."""
    return hashlib.sha256(f"{message.ref}/{message.id}".encode()).hexdigest()[:32]


def _check(body: dict[str, Any]) -> None:
    """The board drops what is over these limits, and the agent would not hear of it: it would wait for an answer that never comes."""

    def size(text: str) -> int:
        return len(text.encode("utf-16-le", "surrogatepass")) // 2  # as the board counts

    if size(body.get("title", "")) > 200:
        raise ValueError("a title takes at most 200 characters")
    if size(body["text"]) > 100_000:
        raise ValueError("a message takes at most 100,000 characters")
    if len(body["to"]) > 1000 or any(size(name) > 100 for name in body["to"]):
        raise ValueError("a message takes at most 1,000 recipients, of 100 characters each")
    options = body.get("options")
    if options is not None and not (2 <= len(options) <= 5 and all(0 < size(o) <= 60 for o in options)):
        raise ValueError("a question takes 2 to 5 options of 1 to 60 characters")
