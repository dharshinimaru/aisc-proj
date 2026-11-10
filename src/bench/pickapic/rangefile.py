"""A read-only, seekable file over HTTP range requests with a coalescing window, for reading a few small column
chunks out of huge parquet files (image bytes sit between them) without downloading the images."""
import io
import requests

class RangeFile(io.RawIOBase):
    def __init__(self, url: str, session: requests.Session | None = None, window: int = 256 * 1024):
        self.url, self.s, self.window = url, session or requests.Session(), window
        self.pos = 0
        self.cache: list[tuple[int, bytes]] = []
        self.requests = 0
        self.bytes = 0
        r = self._get(0, 1)
        self.size = int(r.headers["Content-Range"].split("/")[1])

    def _get(self, start: int, end_incl: int):
        import time
        last = "no response"
        for attempt in range(8):
            try:
                r = self.s.get(self.url, headers={"Range": f"bytes={start}-{end_incl}"}, timeout=90)
                if r.status_code in (200, 206):
                    self.requests += 1
                    self.bytes += len(r.content)
                    return r
                last = f"HTTP {r.status_code}"
                if r.status_code in (429, 500, 502, 503, 504):
                    time.sleep(min(60, float(r.headers.get("Retry-After", 2 ** attempt))))
                    continue
                r.raise_for_status()
            except requests.RequestException as e:
                last = f"{type(e).__name__}"
                time.sleep(min(60, 2 ** attempt))
        raise IOError(f"range request failed ({last}): {self.url} {start}-{end_incl}")

    def readable(self): return True
    def seekable(self): return True
    def tell(self): return self.pos
    def seek(self, off, whence=0):
        self.pos = off if whence == 0 else (self.pos + off if whence == 1 else self.size + off)
        return self.pos

    def read(self, n=-1):
        if n is None or n < 0: n = self.size - self.pos
        n = min(n, self.size - self.pos)
        if n <= 0: return b""
        for start, buf in self.cache:
            if start <= self.pos and self.pos + n <= start + len(buf):
                out = buf[self.pos - start : self.pos - start + n]
                self.pos += n
                return out
        end = min(self.size, self.pos + max(n, self.window))
        buf = self._get(self.pos, end - 1).content
        self.cache.append((self.pos, buf))
        if len(self.cache) > 64: self.cache.pop(0)
        out = buf[:n]
        self.pos += n
        return out

    def readinto(self, b):
        data = self.read(len(b)); b[: len(data)] = data; return len(data)
