#!/usr/bin/env python3
"""Tiny CDP peer that makes history read and command failures deterministic."""
import json
import os

mode = os.environ["QUE_TEST_HISTORY"]
moves = reads = 0


def packets():
    buffer = b""
    while chunk := os.read(3, 65536):
        buffer += chunk
        while b"\0" in buffer:
            data, buffer = buffer.split(b"\0", 1)
            yield json.loads(data)


def send(value):
    os.write(4, json.dumps(value).encode() + b"\0")


for request in packets():
    method = request["method"]
    result = {}
    error = None
    if method == "Target.createBrowserContext":
        result = dict(browserContextId="context")
    elif method == "Target.createTarget":
        result = dict(targetId="main")
    elif method == "Target.attachToTarget":
        result = dict(sessionId="session")
    elif method == "Page.getNavigationHistory":
        reads += 1
        result = dict(currentIndex=0 if moves else 1, entries=[
            dict(id=11, url="about:blank#first"), dict(id=12, url="about:blank#second")])
        if mode == "before" or reads == 2:
            error = "Other error" if mode == "other" else "Not attached to an active page"
    elif method == "Page.navigateToHistoryEntry":
        assert request["params"]["entryId"] == 11
        moves += 1
        if mode == "command":
            error = "Not attached to an active page"
    elif method == "Runtime.evaluate":
        assert request["params"]["expression"] == "document.readyState==='complete'"
        result = dict(result=dict(value=True))
    elif method == "Browser.getVersion":
        result = dict(moves=moves, reads=reads)
    if error:
        send(dict(id=request["id"], error=dict(message=error)))
    else:
        send(dict(id=request["id"], result=result))
    if method == "Browser.close":
        break
