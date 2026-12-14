"""
Outbound connections for user-supplied URLs.

A link must not be able to reach this machine, the private network or cloud metadata
services. The name is resolved once, every address is checked, and the connection is
made to the checked address, so DNS cannot change the answer in between.
"""

import http.client
import ipaddress
import socket
import ssl
from collections.abc import Callable

from .errors import IngestError

Connector = Callable[[str, int, float], http.client.HTTPConnection]

# IPv6 ranges that can carry an IPv4 address to somewhere private.
_TRANSLATION_NETWORKS = tuple(
    ipaddress.ip_network(n) for n in ("64:ff9b::/96", "64:ff9b:1::/48", "2002::/16", "2001::/32")
)


def is_public_address(value: str) -> bool:
    address = ipaddress.ip_address(value.split("%")[0])
    if isinstance(address, ipaddress.IPv6Address):
        if address.ipv4_mapped:
            address = address.ipv4_mapped
        elif any(address in network for network in _TRANSLATION_NETWORKS):
            return False
    return address.is_global and not address.is_multicast and not address.is_reserved


def resolve_public(host: str, port: int) -> str:
    try:
        results = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as error:
        raise IngestError("invalid_url", "That address could not be found.") from error
    addresses = [str(result[4][0]) for result in results]
    # Refuse if any answer is private: the name is not trustworthy.
    if not addresses or not all(is_public_address(a) for a in addresses):
        raise IngestError("invalid_url", "That link doesn't point to a public server.")
    return addresses[0]


class _PinnedConnection(http.client.HTTPSConnection):
    def __init__(self, host: str, address: str, port: int, timeout: float) -> None:
        self._tls = ssl.create_default_context()
        super().__init__(host, port, timeout=timeout, context=self._tls)
        self._address = address

    def connect(self) -> None:
        sock = socket.create_connection((self._address, self.port), self.timeout)
        # The certificate is still verified against the host name.
        self.sock = self._tls.wrap_socket(sock, server_hostname=self.host)


def connect_public(host: str, port: int, timeout: float) -> http.client.HTTPConnection:
    return _PinnedConnection(host, resolve_public(host, port), port, timeout)
