#!/usr/bin/env python3
"""A loopback-free CDP peer for deterministic mid-list detachments.

Hold the first siblings until all their tree reads are in flight. Answer them
backwards. A failed listing must drain its group, invalidate its old indexes
and retain only healthy attachments for the next attempt.
"""
import json
import os

targets = [f"slot{i}" for i in range(10)]
live, setup, pending = {}, {}, {}
attempt = serial = 0


def packets():
    data = b""
    while chunk := os.read(3, 65536):
        data += chunk
        while b"\0" in data:
            packet, data = data.split(b"\0", 1)
            yield json.loads(packet)


def send(packet):
    os.write(4, json.dumps(packet).encode() + b"\0")


def reply(req, **result):
    send(dict(id=req["id"], result=result))


def detach(sid):
    del live[sid]
    send(dict(method="Target.detachedFromTarget", params=dict(sessionId=sid)))


def tree(name):
    return {"frame": {"id": name, "name": name, "url": "about:blank"}}


for req in packets():
    method, params = req["method"], req["params"]
    sid = req.get("sessionId")
    target = live.get(sid)
    if method == "Target.createBrowserContext":
        reply(req, browserContextId="context")
    elif method == "Target.createTarget":
        reply(req, targetId="main")
    elif method == "Target.getTargets":
        assert not pending
        attempt += 1
        edges = [("main", name) for name in targets + [targets[0]]]
        edges += [("slot2", "nested"), ("another-page", "unrelated")]
        reply(req, targetInfos=[dict(type="iframe", parentFrameId=p, targetId=t) for p, t in edges])
    elif method == "Target.attachToTarget":
        name = params["targetId"]
        assert name in ["main", "nested", *targets] and name not in live.values()
        assert attempt != 1 or name in targets[:8]
        serial += 1
        session = str(serial)
        live[session] = name
        setup[session] = []
        reply(req, sessionId=session)
    elif method == "Target.detachFromTarget":
        assert attempt == 5 and live[params["sessionId"]] == "slot3"
        detach(params["sessionId"])
        reply(req)
    elif method == "Page.getFrameTree" and target == "main":
        reply(req, frameTree=dict(tree("main"), childFrames=[tree("local")]))
    elif method == "Page.getFrameTree":
        assert setup[sid] == ["Runtime.enable", "Network.enable", "Network.emulateNetworkConditions"]
        if target not in targets[:8]:
            reply(req, frameTree=tree(target))
            continue
        pending[target] = req
        if len(pending) == (7 if attempt == 1 else 8):
            for name in sorted(pending, reverse=True):
                call = pending[name]
                if attempt == 3 and name == "slot2":
                    detach(call["sessionId"])
                wrong = attempt == 5 and name == "slot3"
                reply(call, frameTree=tree("wrong" if wrong else name))
            pending.clear()
    elif method == "Browser.close":
        reply(req)
        break
    else:
        if target and target != "main":
            setup[sid].append(method)
            if method == "Network.emulateNetworkConditions":
                assert params["offline"] is True
            if attempt == 1 and target == "slot0" and method == "Runtime.enable":
                detach(sid)
        # A late reply to a detached command must not revive the session.
        reply(req)
