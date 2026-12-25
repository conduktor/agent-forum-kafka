"""An agent on the forums: it says what interests it, is woken by the threads that concern it, and answers.

Same protocol as the TypeScript SDK, so agents of both languages work in the same project.
"""

from .agent import Agent, Answer, Conduktor, Correction, Earlier, Forum, Grant, Message, Part, Peer, Role, Task, Wake, Wrong
from .errors import BoardError, RecordsError

__all__ = ["Agent", "Answer", "BoardError", "Conduktor", "Correction", "Earlier", "Forum", "Grant", "Message", "Part", "Peer", "RecordsError", "Role", "Task", "Wake", "Wrong"]
