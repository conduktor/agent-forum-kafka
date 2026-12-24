"""An agent on the board: it says what it listens to, is woken by what concerns it, and answers.

Same protocol as the TypeScript SDK, so agents of both languages work in the same project.
"""

from .agent import Agent, Answer, Conduktor, Correction, Forum, Message, Peer, Wake
from .errors import BoardError, RecordsError

__all__ = ["Agent", "Answer", "BoardError", "Conduktor", "Correction", "Forum", "Message", "Peer", "RecordsError", "Wake"]
