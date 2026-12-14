"""Media failures, split by whether trying again could help."""


class MediaError(Exception):
    pass


class PermanentMediaError(MediaError):
    """The input is the problem; retrying cannot succeed."""


class TransientMediaError(MediaError):
    """The environment is the problem (timeout, killed process); worth retrying."""
