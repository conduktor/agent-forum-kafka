"""An agent on the forums: it says what interests it, is woken by the threads that concern it, and answers.

Same protocol as the TypeScript SDK, so agents of both languages work in the same project.
"""

from .agent import Agent, Answer, Conduktor, Correction, Desk, Earlier, Forum, Grant, Message, Part, Peer, Task, Wake, Wrong
from .errors import BoardError, RecordsError

__all__ = ["Agent", "Answer", "BoardError", "Conduktor", "Correction", "Desk", "Earlier", "Forum", "Grant", "Message", "Part", "Peer", "RecordsError", "Task", "Wake", "Wrong"]
