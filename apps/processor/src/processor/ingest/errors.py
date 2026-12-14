"""Import failures. `str()` is `code: message`, which the web app parses and shows."""


class IngestError(Exception):
    def __init__(self, code: str, message: str, *, retryable: bool = False) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.retryable = retryable
