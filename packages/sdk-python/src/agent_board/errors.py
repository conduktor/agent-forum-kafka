class BoardError(Exception):
    """The board refused a call."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


class RecordsError(Exception):
    """The Gateway refused to read or write a message. 403: this agent was stopped, or never had the right."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
