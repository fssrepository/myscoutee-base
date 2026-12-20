import asyncio
import json
import os
import time
from bisect import bisect_left
from pathlib import Path

from starlette.responses import PlainTextResponse, Response

limits = (1, 2, 5, 10, 20, 30, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 2000, 5000, 10000, 30000)
port = int(os.getenv("MANAGEMENT_SERVER_PORT", "8081"))


class Management:
    """Expose management handlers only on the separate pod listener."""

    def __init__(self, app):
        self.app = app
        self.counts = {}
        self.pending = False
        self.snapshots = Path(os.environ["MYSCOUTEE_METRICS_DIRECTORY"])

    def flush(self):
        path = self.snapshots / str(os.getpid())
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.counts))
        tmp.replace(path)
        self.pending = False

    def metrics(self):
        result = ["# TYPE http_server_requests_seconds histogram"]
        totals = {}
        for path in self.snapshots.iterdir():
            if not path.name.isdigit() or not Path("/proc", path.name).exists():
                continue
            for status, values in json.loads(path.read_text()).items():
                row = totals.setdefault(status, [0] * (len(limits) + 2))
                for i, n in enumerate(values):
                    row[i] += n
        for status, row in totals.items():
            label = f'status="{status}"'
            count = 0
            for i, boundary in enumerate((*limits, None)):
                count += row[i]
                limit = str(boundary / 1000).rstrip("0").rstrip(".") if boundary else "+Inf"
                result.append(f'http_server_requests_seconds_bucket{{{label},le="{limit}"}} {count}')
            result.append(f"http_server_requests_seconds_count{{{label}}} {count}")
            result.append(f"http_server_requests_seconds_sum{{{label}}} {row[-1] / 1e9}")
        return PlainTextResponse("\n".join(result) + "\n")

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            return await self.app(scope, receive, send)
        if scope["server"][1] == port:
            if scope["type"] != "http":
                return await send({"type": "websocket.close", "code": 1008})
            if scope["method"] == "GET" and scope["path"] == "/health":
                return await self.app(scope, receive, send)
            response = (
                await asyncio.to_thread(self.metrics)
                if scope["path"] == "/metrics" and scope["method"] == "GET"
                else Response(status_code=404)
            )
            return await response(scope, receive, send)
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        start = time.monotonic_ns()

        async def record(message):
            if message["type"] == "http.response.start":
                status = message["status"]
                if status not in self.counts:
                    self.counts[status] = [0] * (len(limits) + 2)
                elapsed = time.monotonic_ns() - start
                row = self.counts[status]
                row[bisect_left(limits, elapsed / 1e6)] += 1
                row[-1] += elapsed
                if not self.pending:
                    self.pending = True
                    asyncio.get_running_loop().call_later(1, self.flush)
            await send(message)

        await self.app(scope, receive, record)


def serve(config):
    import tempfile

    import uvicorn
    from uvicorn.supervisors import Multiprocess

    with tempfile.TemporaryDirectory() as snapshots:
        os.environ["MYSCOUTEE_METRICS_DIRECTORY"] = snapshots
        private = uvicorn.Config(config.app, host=os.getenv("MANAGEMENT_SERVER_ADDRESS", "0.0.0.0"), port=port)
        with config.bind_socket() as app, private.bind_socket() as mgmt:
            sockets = [app, mgmt]
            if config.workers > 1:
                Multiprocess(config, sockets=sockets).run()
            else:
                uvicorn.Server(config).run(sockets=sockets)
