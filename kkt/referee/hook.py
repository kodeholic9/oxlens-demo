# author: kodeholic (powered by Claude)
"""HOOK 입구(zenoh · mTLS) 연결 — 사실 구독 · 현황 조회 · 권한 제어(정:§22 · 설계 20261204a §2).

- 사실: 3rd 가 `ox/{ns}/pub/v1/facts/sub/{account}` queryable 을 선언하고 hub 가 묶음을 get 으로 민다. `reply` 가 ACK 다(정:`oxlens_server_spec.md:6777-6778`).
  최소 한 번 배달이라 `fact_id` 로 거른다(`:6647`).
- 조회: `q/room/{R}` get → 방 상세 + floor{speaker, queue, start}.
- 제어: `ctl/room/{R}/permission` get · payload {"user_id", "permission"} → 적용된 비트 넷(`:6659-6681`).
  ★오디오 전용 방이라 늘 publish_video · publish_screen 을 거짓으로 싣는다 — 넷 다 참으로 올리면 방 갱신값이 지워지는 서버 결함
  (`oxsfud/src/room/mod.rs:431-447`)을 밟지 않는다.
zenoh 호출은 막히는 API 라 스레드에서 부르고 결과를 asyncio 루프로 넘긴다.
"""
from __future__ import annotations

import asyncio
import json
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from typing import Callable

import zenoh


class Hook:
    def __init__(self, endpoint: str, ns: str, account: str, pki: dict, loop: asyncio.AbstractEventLoop,
                 on_facts: Callable[[list[dict]], None], log: Callable[..., None]):
        conf = {
            "mode": "client",
            "connect": {"endpoints": [endpoint]},
            "scouting": {"multicast": {"enabled": False}, "gossip": {"enabled": False}},
            "transport": {"link": {"tls": {
                "root_ca_certificate": pki["ca"],
                "connect_certificate": pki["cert"],
                "connect_private_key": pki["key"],
                "enable_mtls": True,
            }}},
        }
        self.ns, self.account, self.loop, self.on_facts, self.log = ns, account, loop, on_facts, log
        self.s = zenoh.open(zenoh.Config.from_json5(json.dumps(conf)))
        self.seen: OrderedDict[str, None] = OrderedDict()
        self.pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="hook")
        self.stop = False
        self.q = self.s.declare_queryable(f"ox/{ns}/pub/v1/facts/sub/{account}")
        threading.Thread(target=self._facts_loop, daemon=True, name="hook-facts").start()
        log(ev="hook_open", endpoint=endpoint, account=account)

    def _facts_loop(self) -> None:
        while not self.stop:
            try:
                query = self.q.try_recv()
            except Exception as e:  # 세션이 닫혔다
                self.log(ev="hook_facts_end", err=str(e))
                return
            if query is None:
                time.sleep(0.003)
                continue
            try:
                body = json.loads(query.payload.to_bytes()) if query.payload is not None else {}
            except ValueError:
                body = {}
            fresh = []
            for f in body.get("facts") or []:
                fid = f.get("fact_id")
                if fid in self.seen:
                    continue
                self.seen[fid] = None
                if len(self.seen) > 4096:
                    self.seen.popitem(last=False)
                fresh.append(f)
            query.reply(query.key_expr, b"ok")
            query.drop()
            if body.get("dropped"):
                self.log(ev="hook_facts_dropped", n=body["dropped"])
            if fresh:
                self.loop.call_soon_threadsafe(self.on_facts, fresh)

    def _get(self, key: str, payload: dict | None, timeout: float = 3.0) -> tuple[bool, object]:
        kw = {"timeout": timeout}
        if payload is not None:
            kw["payload"] = json.dumps(payload).encode()
        for r in self.s.get(f"ox/{self.ns}/pub/v1/{key}", **kw):
            if r.ok is not None:
                return True, json.loads(r.ok.payload.to_bytes() or b"null")
            raw = r.err.payload.to_bytes()
            try:
                return False, json.loads(raw)
            except ValueError:
                return False, raw.decode("utf-8", "replace")
        return False, "no reply"

    def ctl_floor(self, room: str, user: str, floor: bool) -> None:
        """차례 비트 — 결과는 로그로만 남긴다(부른 쪽은 기다리지 않는다)."""
        perm = {"publish_audio": True, "publish_video": False, "publish_screen": False, "floor_request": floor}

        def work() -> None:
            t = time.perf_counter()
            ok, body = self._get(f"ctl/room/{room}/permission", {"user_id": user, "permission": perm})
            self.log(ev="ctl", room=room, user=user, floor=floor, ok=ok, ms=round((time.perf_counter() - t) * 1000, 1),
                     **({} if ok else {"err": body}))
        self.pool.submit(work)

    async def room(self, room: str) -> tuple[bool, object]:
        return await self.loop.run_in_executor(self.pool, self._get, f"q/room/{room}", None)

    def close(self) -> None:
        self.stop = True
        try:
            self.s.close()
        except Exception:
            pass
