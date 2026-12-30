"""Windows Winsock2 AF_UNIX 客户端封装（补齐 CPython Windows 缺失的 socket.AF_UNIX）"""

from __future__ import annotations

import ctypes
import socket as _stdlib_socket  # 触发 CPython 初始化 Winsock2 (WSAStartup)
import struct
from typing import Any

_AF_UNIX = 1
_SOCK_STREAM = 1
_SOL_SOCKET = 0xFFFF
_SO_SNDTIMEO = 0x1005
_SO_RCVTIMEO = 0x1006
_WSAETIMEDOUT = 10060
_UNIX_PATH_MAX = 108
_INVALID_SOCKET = ctypes.c_size_t(-1).value

_ws2: Any = None


def _get_ws2() -> Any:
    global _ws2
    if _ws2 is not None:
        return _ws2
    _ = _stdlib_socket
    dll = ctypes.WinDLL("ws2_32", use_last_error=False)
    dll.socket.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int]
    dll.socket.restype = ctypes.c_size_t
    dll.connect.argtypes = [ctypes.c_size_t, ctypes.c_char_p, ctypes.c_int]
    dll.connect.restype = ctypes.c_int
    dll.send.argtypes = [ctypes.c_size_t, ctypes.c_char_p, ctypes.c_int, ctypes.c_int]
    dll.send.restype = ctypes.c_int
    dll.recv.argtypes = [ctypes.c_size_t, ctypes.c_char_p, ctypes.c_int, ctypes.c_int]
    dll.recv.restype = ctypes.c_int
    dll.setsockopt.argtypes = [ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
    dll.setsockopt.restype = ctypes.c_int
    dll.closesocket.argtypes = [ctypes.c_size_t]
    dll.closesocket.restype = ctypes.c_int
    dll.WSAGetLastError.argtypes = []
    dll.WSAGetLastError.restype = ctypes.c_int
    _ws2 = dll
    return dll


def _raise_wsa_error(op: str, ws2: Any) -> None:
    err = int(ws2.WSAGetLastError())
    if err == _WSAETIMEDOUT:
        raise TimeoutError(f"winsock {op} timed out (WSA {err})")
    raise OSError(err, f"winsock {op} failed (WSA {err})")


class WinUnixSocket:
    """最小兼容 Python socket 接口的 Windows AF_UNIX 流式客户端"""

    def __init__(self) -> None:
        self._ws2 = _get_ws2()
        fd = int(self._ws2.socket(_AF_UNIX, _SOCK_STREAM, 0))
        if fd == _INVALID_SOCKET:
            _raise_wsa_error("socket", self._ws2)
        self._fd: int | None = fd

    def __enter__(self) -> WinUnixSocket:
        return self

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        self.close()

    def settimeout(self, value: float | None) -> None:
        if self._fd is None:
            raise OSError("socket is closed")
        ms = 0 if value is None else max(1, int(round(value * 1000)))
        opt = ctypes.c_uint32(ms)
        for name in (_SO_RCVTIMEO, _SO_SNDTIMEO):
            if self._ws2.setsockopt(self._fd, _SOL_SOCKET, name, ctypes.byref(opt), ctypes.sizeof(opt)) != 0:
                _raise_wsa_error("setsockopt", self._ws2)

    def connect(self, address: str) -> None:
        if self._fd is None:
            raise OSError("socket is closed")
        encoded = address.encode("utf-8")
        if len(encoded) >= _UNIX_PATH_MAX:
            raise OSError(f"AF_UNIX path too long ({len(encoded)} >= {_UNIX_PATH_MAX}): {address}")
        sockaddr = struct.pack(f"<H{_UNIX_PATH_MAX}s", _AF_UNIX, encoded)
        if self._ws2.connect(self._fd, sockaddr, len(sockaddr)) != 0:
            _raise_wsa_error("connect", self._ws2)

    def send(self, data: bytes | bytearray | memoryview) -> int:
        if self._fd is None:
            raise OSError("socket is closed")
        buf = bytes(data)
        if not buf:
            return 0
        sent = int(self._ws2.send(self._fd, buf, len(buf), 0))
        if sent < 0:
            _raise_wsa_error("send", self._ws2)
        return sent

    def recv(self, bufsize: int) -> bytes:
        if self._fd is None:
            raise OSError("socket is closed")
        buf = ctypes.create_string_buffer(bufsize)
        received = int(self._ws2.recv(self._fd, buf, bufsize, 0))
        if received < 0:
            _raise_wsa_error("recv", self._ws2)
        return buf.raw[:received]

    def close(self) -> None:
        fd, self._fd = self._fd, None
        if fd is not None:
            self._ws2.closesocket(fd)
